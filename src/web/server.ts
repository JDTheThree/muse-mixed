import http, {type IncomingMessage, type Server, type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';
import {URL} from 'node:url';
import {Client, type Guild} from 'discord.js';
import {inject, injectable, unmanaged} from 'inversify';
import {TYPES} from '../types.js';
import PlayerManager from '../managers/player.js';
import AddQueryToQueue from '../services/add-query-to-queue.js';
import {STATUS} from '../services/player-types.js';
import {getGuildSettings} from '../utils/get-guild-settings.js';
import {DEFAULT_PLAY_COMMAND_NAME, resolvePlayCommandName} from '../utils/play-command-name.js';
import debug from '../utils/debug.js';
import {
  buildDiscordAuthorizeUrl,
  exchangeDiscordCode,
  WebSessionStore,
  type DiscordCodeExchanger,
  type WebSession,
} from './auth.js';
import {loadWebDashboardConfig, type WebDashboardConfig} from './config.js';
import {
  buildGuildStateSnapshot,
  buildGuildSummary,
  findUserVoiceChannel,
  type WebGuildState,
} from './guild-state.js';
import {renderDashboardHtml} from './ui/render-dashboard.js';
import {DASHBOARD_STYLES} from './ui/styles.js';
import {DASHBOARD_CLIENT_SCRIPT} from './ui/client-script.js';

const MAX_JSON_BODY_BYTES = 16_384;
const SSE_POLL_INTERVAL_MS = 1_000;
const SSE_HEARTBEAT_INTERVAL_MS = 25_000;

interface SseClient {
  readonly guildId: string;
  readonly userId: string;
  readonly res: ServerResponse;
  lastDigest: string;
}

interface PlayRequestBody {
  readonly query?: unknown;
  readonly immediate?: unknown;
  readonly shuffle?: unknown;
  readonly split?: unknown;
  readonly skip?: unknown;
}

class HttpError extends Error {
  constructor(public readonly statusCode: number, message: string) {
    super(message);
    this.name = 'HttpError';
  }
}

const sendJson = (res: ServerResponse, statusCode: number, body: unknown, extraHeaders: Record<string, string | string[]> = {}): void => {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
};

const sendText = (res: ServerResponse, statusCode: number, contentType: string, body: string): void => {
  res.writeHead(statusCode, {
    'content-type': contentType,
    'cache-control': 'no-cache',
  });
  res.end(body);
};

const redirect = (res: ServerResponse, location: string, setCookies: string[] = []): void => {
  const headers: Record<string, string | string[]> = {location};
  if (setCookies.length > 0) {
    headers['set-cookie'] = setCookies;
  }

  res.writeHead(302, headers);
  res.end();
};

const readJsonBody = async <T>(req: IncomingMessage): Promise<T> => new Promise((resolve, reject) => {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  req.on('data', (chunk: Buffer) => {
    totalBytes += chunk.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      reject(new HttpError(413, 'Request body too large.'));
      req.destroy();
      return;
    }

    chunks.push(chunk);
  });

  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) {
      resolve({} as T);
      return;
    }

    try {
      resolve(JSON.parse(raw) as T);
    } catch {
      reject(new HttpError(400, 'Invalid JSON body.'));
    }
  });

  req.on('error', error => {
    reject(error);
  });
});

const getStateDigest = (state: WebGuildState): string => JSON.stringify({
  ...state,
  updatedAt: 0,
});

@injectable()
export default class WebDashboardServer {
  private readonly client: Client;
  private readonly playerManager: PlayerManager;
  private readonly addQueryToQueue: AddQueryToQueue;
  private readonly codeExchanger: DiscordCodeExchanger;
  private readonly sseClients = new Set<SseClient>();

  private config?: WebDashboardConfig;
  private sessionStore?: WebSessionStore;
  private server?: Server;
  private pollTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;

  constructor(
    @inject(TYPES.Client) client: Client,
    @inject(TYPES.Managers.Player) playerManager: PlayerManager,
    @inject(TYPES.Services.AddQueryToQueue) addQueryToQueue: AddQueryToQueue,
    @unmanaged() codeExchanger: DiscordCodeExchanger = exchangeDiscordCode,
  ) {
    this.client = client;
    this.playerManager = playerManager;
    this.addQueryToQueue = addQueryToQueue;
    this.codeExchanger = codeExchanger;
  }

  public async start(explicitConfig?: WebDashboardConfig): Promise<string | null> {
    if (this.server) {
      return this.getListeningUrl();
    }

    const config = explicitConfig ?? loadWebDashboardConfig(process.env, this.client.user?.id ?? '');
    if (!config.enabled) {
      return null;
    }

    if (!config.hasExplicitSessionSecret) {
      console.warn('WEB_SESSION_SECRET is not set; web dashboard sessions will reset on bot restart.');
    }

    this.config = config;
    this.sessionStore = new WebSessionStore(config);

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    this.pollTimer = setInterval(() => {
      void this.pollSseClients();
    }, SSE_POLL_INTERVAL_MS);
    this.pollTimer.unref();

    this.heartbeatTimer = setInterval(() => {
      for (const client of this.sseClients) {
        if (!client.res.writableEnded) {
          client.res.write(': ping\n\n');
        }
      }
    }, SSE_HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref();

    return this.getListeningUrl();
  }

  public async stop(): Promise<void> {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }

    for (const client of this.sseClients) {
      if (!client.res.writableEnded) {
        client.res.end();
      }
    }

    this.sseClients.clear();

    const activeServer = this.server;
    this.server = undefined;
    if (!activeServer) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      activeServer.close(error => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
    });
  }

  public getListeningUrl(): string | null {
    if (!this.server || !this.config) {
      return null;
    }

    const address = this.server.address() as AddressInfo | null;
    if (!address) {
      return this.config.baseUrl;
    }

    const host = address.address === '0.0.0.0' || address.address === '::' ? 'localhost' : address.address;
    return `http://${host}:${address.port}`;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', this.config?.baseUrl ?? 'http://localhost');

    try {
      if (await this.handleStaticOrAuthRoute(method, url, req, res)) {
        return;
      }

      if (await this.handleApiRoute(method, url, req, res)) {
        return;
      }

      sendJson(res, 404, {error: 'Not found.'});
    } catch (error: unknown) {
      if (res.headersSent) {
        if (!res.writableEnded) {
          res.end();
        }

        return;
      }

      if (error instanceof HttpError) {
        sendJson(res, error.statusCode, {error: error.message});
        return;
      }

      const message = error instanceof Error ? error.message : 'Unexpected server error.';
      debug('Web dashboard request failed (%s %s): %s', method, url.pathname, message);
      sendJson(res, 400, {error: message});
    }
  }

  private async handleStaticOrAuthRoute(
    method: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> {
    if (method === 'GET' && url.pathname === '/') {
      sendText(res, 200, 'text/html; charset=utf-8', renderDashboardHtml());
      return true;
    }

    if (method === 'GET' && url.pathname === '/app.css') {
      sendText(res, 200, 'text/css; charset=utf-8', DASHBOARD_STYLES);
      return true;
    }

    if (method === 'GET' && url.pathname === '/app.js') {
      sendText(res, 200, 'application/javascript; charset=utf-8', DASHBOARD_CLIENT_SCRIPT);
      return true;
    }

    if (method === 'GET' && url.pathname === '/auth/login') {
      const {state, cookie} = this.sessionStore!.createOAuthStateCookie();
      const authorizeUrl = buildDiscordAuthorizeUrl(this.config!, state);
      redirect(res, authorizeUrl, [cookie]);
      return true;
    }

    if (method === 'GET' && url.pathname === '/auth/callback') {
      await this.handleOAuthCallback(url, req, res);
      return true;
    }

    if (method === 'POST' && url.pathname === '/auth/logout') {
      const session = this.sessionStore!.getSessionFromRequest(req);
      if (session && !this.sessionStore!.verifyCsrf(req, session)) {
        throw new HttpError(403, 'Invalid CSRF token.');
      }

      const clearCookie = this.sessionStore!.deleteSessionFromRequest(req);
      sendJson(res, 200, {ok: true}, {'set-cookie': clearCookie});
      return true;
    }

    return false;
  }

  private async handleOAuthCallback(url: URL, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const clearStateCookie = this.sessionStore!.clearOAuthStateCookie();
    const errorParam = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');

    if (errorParam || !code || !this.sessionStore!.verifyOAuthState(req, state)) {
      redirect(res, '/?auth_error=login_failed', [clearStateCookie]);
      return;
    }

    try {
      const oauthUser = await this.codeExchanger(this.config!, code);
      const {cookie} = this.sessionStore!.createSession(oauthUser);
      redirect(res, '/', [clearStateCookie, cookie]);
    } catch (error: unknown) {
      debug('Discord OAuth2 callback failed: %O', error);
      redirect(res, '/?auth_error=oauth_exchange_failed', [clearStateCookie]);
    }
  }

  private async handleApiRoute(
    method: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> {
    if (method === 'GET' && url.pathname === '/api/me') {
      const session = this.requireSession(req);
      const guilds = this.getSharedGuilds(session).map(guild => (
        buildGuildSummary(guild, this.playerManager.getExisting(guild.id))
      ));

      sendJson(res, 200, {
        user: {
          id: session.userId,
          username: session.username,
          displayName: session.displayName,
          avatarUrl: session.avatarUrl,
        },
        csrfToken: session.csrfToken,
        guilds,
      });
      return true;
    }

    const guildRouteMatch = /^\/api\/guilds\/([^/]+)\/([a-z-]+)$/.exec(url.pathname);
    if (!guildRouteMatch) {
      return false;
    }

    const [, guildId, action] = guildRouteMatch;
    const session = this.requireSession(req);
    const guild = this.requireAuthorizedGuild(session, guildId);

    if (method === 'GET' && action === 'state') {
      const state = await this.buildStateForGuild(guild, session.userId);
      sendJson(res, 200, state);
      return true;
    }

    if (method === 'GET' && action === 'events') {
      await this.handleSseSubscription(guild, session, req, res);
      return true;
    }

    if (method === 'POST') {
      this.requireCsrf(req, session);
      await this.handleGuildAction({action, guild, session, req, res});
      return true;
    }

    return false;
  }

  private async handleGuildAction({
    action,
    guild,
    session,
    req,
    res,
  }: {
    action: string;
    guild: Guild;
    session: WebSession;
    req: IncomingMessage;
    res: ServerResponse;
  }): Promise<void> {
    const userVoiceChannel = findUserVoiceChannel(guild, session.userId);
    if (!userVoiceChannel) {
      throw new HttpError(403, 'You must be in a voice channel in this server to control playback.');
    }

    switch (action) {
      case 'play': {
        const body = await readJsonBody<PlayRequestBody>(req);
        if (typeof body.query !== 'string' || !body.query.trim()) {
          throw new HttpError(400, 'Please enter a song name or URL.');
        }

        const result = await this.addQueryToQueue.addFromWeb({
          guild,
          userId: session.userId,
          query: body.query,
          addToFrontOfQueue: Boolean(body.immediate),
          shuffleAdditions: Boolean(body.shuffle),
          shouldSplitChapters: Boolean(body.split),
          skipCurrentTrack: Boolean(body.skip),
        });
        const state = await this.buildStateForGuild(guild, session.userId);
        await this.broadcastGuildState(guild.id);
        sendJson(res, 200, {ok: true, result, state});
        return;
      }

      case 'pause': {
        const player = this.playerManager.get(guild.id);
        if (player.status !== STATUS.PLAYING) {
          throw new HttpError(400, 'Not currently playing.');
        }

        player.pause();
        const state = await this.buildStateForGuild(guild, session.userId);
        await this.broadcastGuildState(guild.id);
        sendJson(res, 200, {ok: true, state});
        return;
      }

      case 'resume': {
        const player = this.playerManager.get(guild.id);
        if (player.status === STATUS.PLAYING) {
          throw new HttpError(400, 'Already playing.');
        }

        if (!player.getCurrent()) {
          throw new HttpError(400, 'Nothing to play.');
        }

        if (player.voiceConnection) {
          await player.ensureVoiceConnectionReady();
        } else {
          await player.connect(userVoiceChannel);
        }

        await player.play();
        const state = await this.buildStateForGuild(guild, session.userId);
        await this.broadcastGuildState(guild.id);
        sendJson(res, 200, {ok: true, state});
        return;
      }

      case 'skip': {
        const player = this.playerManager.get(guild.id);
        try {
          await player.forward(1);
        } catch (error: unknown) {
          if (error instanceof Error && error.message === 'No songs in queue to forward to.') {
            throw new HttpError(400, 'No song to skip to.');
          }

          throw error;
        }

        const state = await this.buildStateForGuild(guild, session.userId);
        await this.broadcastGuildState(guild.id);
        sendJson(res, 200, {ok: true, state});
        return;
      }

      case 'clear': {
        const player = this.playerManager.get(guild.id);
        player.clear();
        const state = await this.buildStateForGuild(guild, session.userId);
        await this.broadcastGuildState(guild.id);
        sendJson(res, 200, {ok: true, state});
        return;
      }

      default: {
        throw new HttpError(404, 'Unknown action.');
      }
    }
  }

  private async handleSseSubscription(
    guild: Guild,
    session: WebSession,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });

    const initialState = await this.buildStateForGuild(guild, session.userId);
    const clientEntry: SseClient = {
      guildId: guild.id,
      userId: session.userId,
      res,
      lastDigest: getStateDigest(initialState),
    };

    this.sseClients.add(clientEntry);
    res.write(`event: state\ndata: ${JSON.stringify(initialState)}\n\n`);

    const cleanup = () => {
      this.sseClients.delete(clientEntry);
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
  }

  private async broadcastGuildState(guildId: string): Promise<void> {
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) {
      return;
    }

    const targets = [...this.sseClients].filter(entry => entry.guildId === guildId);
    await Promise.all(targets.map(async entry => this.pushStateIfChanged(guild, entry, true)));
  }

  private async pollSseClients(): Promise<void> {
    if (this.sseClients.size === 0) {
      return;
    }

    await Promise.all([...this.sseClients].map(async entry => {
      const guild = this.client.guilds.cache.get(entry.guildId);
      if (!guild || entry.res.writableEnded) {
        this.sseClients.delete(entry);
        return;
      }

      await this.pushStateIfChanged(guild, entry, false);
    }));
  }

  private async pushStateIfChanged(guild: Guild, entry: SseClient, force: boolean): Promise<void> {
    if (entry.res.writableEnded) {
      this.sseClients.delete(entry);
      return;
    }

    const state = await this.buildStateForGuild(guild, entry.userId);
    const digest = getStateDigest(state);
    if (!force && digest === entry.lastDigest) {
      return;
    }

    entry.lastDigest = digest;
    entry.res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
  }

  private async buildStateForGuild(guild: Guild, userId: string): Promise<WebGuildState> {
    let playCommandName = DEFAULT_PLAY_COMMAND_NAME;
    try {
      const settings = await getGuildSettings(guild.id);
      playCommandName = resolvePlayCommandName(settings.playCommandName);
    } catch {
      playCommandName = DEFAULT_PLAY_COMMAND_NAME;
    }

    return buildGuildStateSnapshot({
      guild,
      player: this.playerManager.getExisting(guild.id),
      userId,
      playCommandName,
    });
  }

  private requireSession(req: IncomingMessage): WebSession {
    const session = this.sessionStore?.getSessionFromRequest(req) ?? null;
    if (!session) {
      throw new HttpError(401, 'Authentication required.');
    }

    return session;
  }

  private requireCsrf(req: IncomingMessage, session: WebSession): void {
    if (!this.sessionStore?.verifyCsrf(req, session)) {
      throw new HttpError(403, 'Invalid CSRF token.');
    }
  }

  private requireAuthorizedGuild(session: WebSession, guildId: string): Guild {
    if (!session.guildIds.has(guildId)) {
      throw new HttpError(403, 'You do not have access to this server.');
    }

    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) {
      throw new HttpError(404, 'Bot is not in this server.');
    }

    return guild;
  }

  private getSharedGuilds(session: WebSession): Guild[] {
    return [...this.client.guilds.cache.values()]
      .filter(guild => session.guildIds.has(guild.id))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
}
