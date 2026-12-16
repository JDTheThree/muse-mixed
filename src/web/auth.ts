import crypto from 'node:crypto';
import type {IncomingMessage} from 'node:http';
import got from 'got';
import type {WebDashboardConfig} from './config.js';

export const SESSION_COOKIE_NAME = 'muse_session';
export const OAUTH_STATE_COOKIE_NAME = 'muse_oauth_state';

const SESSION_TTL_SECONDS = 24 * 60 * 60;
const OAUTH_STATE_TTL_SECONDS = 10 * 60;
const DISCORD_API_BASE = 'https://discord.com/api/v10';
const DISCORD_AUTHORIZE_URL = 'https://discord.com/oauth2/authorize';
const REQUEST_TIMEOUT_MS = 10_000;

export interface DiscordOAuthUser {
  readonly id: string;
  readonly username: string;
  readonly globalName: string | null;
  readonly avatarUrl: string | null;
  readonly guildIds: readonly string[];
}

export interface WebSession {
  readonly id: string;
  readonly userId: string;
  readonly username: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly guildIds: ReadonlySet<string>;
  readonly csrfToken: string;
  readonly expiresAt: number;
}

export type DiscordCodeExchanger = (
  config: WebDashboardConfig,
  code: string,
) => Promise<DiscordOAuthUser>;

interface DiscordTokenResponse {
  readonly access_token: string;
}

interface DiscordUserResponse {
  readonly id: string;
  readonly username: string;
  readonly global_name?: string | null;
  readonly avatar?: string | null;
}

interface DiscordGuildSummary {
  readonly id: string;
}

const timingSafeEqualStrings = (a: string, b: string): boolean => {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }

  return crypto.timingSafeEqual(bufA, bufB);
};

export const parseCookies = (cookieHeader?: string): Record<string, string> => {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) {
    return cookies;
  }

  for (const part of cookieHeader.split(';')) {
    const separatorIndex = part.indexOf('=');
    if (separatorIndex === -1) {
      continue;
    }

    const name = part.slice(0, separatorIndex).trim();
    const rawValue = part.slice(separatorIndex + 1).trim();
    if (!name) {
      continue;
    }

    try {
      cookies[name] = decodeURIComponent(rawValue);
    } catch {
      cookies[name] = rawValue;
    }
  }

  return cookies;
};

export const serializeCookie = (
  name: string,
  value: string,
  options: {maxAgeSeconds: number; secure: boolean},
): string => {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${options.maxAgeSeconds}`,
  ];

  if (options.secure) {
    parts.push('Secure');
  }

  return parts.join('; ');
};

export const signValue = (value: string, secret: string): string => {
  const signature = crypto
    .createHmac('sha256', secret)
    .update(value)
    .digest('base64url');
  return `${value}.${signature}`;
};

export const verifySignedValue = (signed: string | undefined, secret: string): string | null => {
  if (!signed) {
    return null;
  }

  const dotIndex = signed.lastIndexOf('.');
  if (dotIndex <= 0) {
    return null;
  }

  const value = signed.slice(0, dotIndex);
  const expected = signValue(value, secret);
  return timingSafeEqualStrings(signed, expected) ? value : null;
};

export const buildDiscordAuthorizeUrl = (config: WebDashboardConfig, state: string): string => {
  const params = new URLSearchParams({
    client_id: config.discordClientId,
    redirect_uri: `${config.baseUrl}/auth/callback`,
    response_type: 'code',
    scope: 'identify guilds',
    state,
  });

  return `${DISCORD_AUTHORIZE_URL}?${params.toString()}`;
};

export const exchangeDiscordCode: DiscordCodeExchanger = async (config, code) => {
  const tokenResponse = await got.post(`${DISCORD_API_BASE}/oauth2/token`, {
    form: {
      client_id: config.discordClientId,
      client_secret: config.discordClientSecret,
      grant_type: 'authorization_code',
      code,
      redirect_uri: `${config.baseUrl}/auth/callback`,
    },
    timeout: {request: REQUEST_TIMEOUT_MS},
    retry: {limit: 0},
  }).json<DiscordTokenResponse>();

  const authHeaders = {
    authorization: `Bearer ${tokenResponse.access_token}`,
  };

  const [user, guilds] = await Promise.all([
    got(`${DISCORD_API_BASE}/users/@me`, {
      headers: authHeaders,
      timeout: {request: REQUEST_TIMEOUT_MS},
      retry: {limit: 0},
    }).json<DiscordUserResponse>(),
    got(`${DISCORD_API_BASE}/users/@me/guilds`, {
      headers: authHeaders,
      timeout: {request: REQUEST_TIMEOUT_MS},
      retry: {limit: 0},
    }).json<DiscordGuildSummary[]>(),
  ]);

  const avatarUrl = user.avatar
    ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=64`
    : null;

  return {
    id: user.id,
    username: user.username,
    globalName: user.global_name ?? null,
    avatarUrl,
    guildIds: guilds.map(guild => guild.id),
  };
};

export class WebSessionStore {
  private readonly sessions = new Map<string, WebSession>();
  private readonly secret: string;
  private readonly secureCookies: boolean;

  constructor(config: Pick<WebDashboardConfig, 'sessionSecret' | 'secureCookies'>) {
    this.secret = config.sessionSecret;
    this.secureCookies = config.secureCookies;
  }

  createOAuthStateCookie(): {state: string; cookie: string} {
    const state = crypto.randomBytes(24).toString('base64url');
    const signed = signValue(state, this.secret);
    const cookie = serializeCookie(OAUTH_STATE_COOKIE_NAME, signed, {
      maxAgeSeconds: OAUTH_STATE_TTL_SECONDS,
      secure: this.secureCookies,
    });

    return {state, cookie};
  }

  clearOAuthStateCookie(): string {
    return serializeCookie(OAUTH_STATE_COOKIE_NAME, '', {
      maxAgeSeconds: 0,
      secure: this.secureCookies,
    });
  }

  verifyOAuthState(req: IncomingMessage, stateParam: string | null): boolean {
    if (!stateParam) {
      return false;
    }

    const cookies = parseCookies(req.headers.cookie);
    const storedState = verifySignedValue(cookies[OAUTH_STATE_COOKIE_NAME], this.secret);
    if (!storedState) {
      return false;
    }

    return timingSafeEqualStrings(storedState, stateParam);
  }

  createSession(user: DiscordOAuthUser): {session: WebSession; cookie: string} {
    this.pruneExpired();

    const id = crypto.randomBytes(24).toString('base64url');
    const csrfToken = crypto.randomBytes(24).toString('base64url');
    const globalName = user.globalName?.trim();
    const session: WebSession = {
      id,
      userId: user.id,
      username: user.username,
      displayName: globalName && globalName.length > 0 ? globalName : user.username,
      avatarUrl: user.avatarUrl,
      guildIds: new Set(user.guildIds),
      csrfToken,
      expiresAt: Date.now() + (SESSION_TTL_SECONDS * 1000),
    };

    this.sessions.set(id, session);

    const cookie = serializeCookie(SESSION_COOKIE_NAME, signValue(id, this.secret), {
      maxAgeSeconds: SESSION_TTL_SECONDS,
      secure: this.secureCookies,
    });

    return {session, cookie};
  }

  getSessionFromRequest(req: IncomingMessage): WebSession | null {
    const cookies = parseCookies(req.headers.cookie);
    const sessionId = verifySignedValue(cookies[SESSION_COOKIE_NAME], this.secret);
    if (!sessionId) {
      return null;
    }

    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }

    if (Date.now() >= session.expiresAt) {
      this.sessions.delete(sessionId);
      return null;
    }

    return session;
  }

  deleteSessionFromRequest(req: IncomingMessage): string {
    const cookies = parseCookies(req.headers.cookie);
    const sessionId = verifySignedValue(cookies[SESSION_COOKIE_NAME], this.secret);
    if (sessionId) {
      this.sessions.delete(sessionId);
    }

    return serializeCookie(SESSION_COOKIE_NAME, '', {
      maxAgeSeconds: 0,
      secure: this.secureCookies,
    });
  }

  verifyCsrf(req: IncomingMessage, session: WebSession): boolean {
    const rawHeader = req.headers['x-csrf-token'];
    const token = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (!token) {
      return false;
    }

    return timingSafeEqualStrings(token, session.csrfToken);
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [id, session] of this.sessions.entries()) {
      if (now >= session.expiresAt) {
        this.sessions.delete(id);
      }
    }
  }
}
