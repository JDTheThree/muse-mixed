import 'reflect-metadata';
import {ChannelType, Collection} from 'discord.js';
import {Container} from 'inversify';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
  getGuildSettings: vi.fn(),
}));

vi.mock('../src/utils/get-guild-settings.js', () => ({
  getGuildSettings: mocks.getGuildSettings,
}));

import {loadWebDashboardConfig} from '../src/web/config.js';
import WebDashboardServer from '../src/web/server.js';
import {MediaSource, STATUS, type QueuedSong} from '../src/services/player-types.js';
import {TYPES} from '../src/types.js';

const makeSong = (title: string, url = 'dQw4w9WgXcQ'): QueuedSong => ({
  source: MediaSource.Youtube,
  title,
  artist: 'Test Artist',
  url,
  length: 210,
  offset: 0,
  playlist: null,
  isLive: false,
  thumbnailUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg',
  addedInChannelId: 'vc-1',
  requestedBy: 'user-1',
});

const extractCookieHeader = (response: Response): string => {
  const raw = response.headers.getSetCookie?.() ?? [];
  return raw.map(cookie => cookie.split(';')[0]).join('; ');
};

let activeServer: WebDashboardServer | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getGuildSettings.mockResolvedValue({playCommandName: 'jam'});
});

afterEach(async () => {
  await activeServer?.stop();
  activeServer = undefined;
});

describe('loadWebDashboardConfig', () => {
  it('defaults to disabled without requiring OAuth credentials', () => {
    const config = loadWebDashboardConfig({});
    expect(config.enabled).toBe(false);
    expect(config.port).toBe(3000);
    expect(config.secureCookies).toBe(false);
  });

  it('requires Discord OAuth credentials when enabled and sets secureCookies for HTTPS', () => {
    expect(() => loadWebDashboardConfig({WEB_ENABLED: 'true', DISCORD_CLIENT_ID: 'app-id'}))
      .toThrow('DISCORD_CLIENT_SECRET');

    const config = loadWebDashboardConfig({
      WEB_ENABLED: 'true',
      WEB_PORT: '8080',
      WEB_BASE_URL: 'https://music.example.com/',
      DISCORD_CLIENT_ID: 'app-id',
      DISCORD_CLIENT_SECRET: 'app-secret',
      WEB_SESSION_SECRET: 'session-secret',
    });

    expect(config.enabled).toBe(true);
    expect(config.port).toBe(8080);
    expect(config.baseUrl).toBe('https://music.example.com');
    expect(config.secureCookies).toBe(true);
    expect(config.hasExplicitSessionSecret).toBe(true);
  });
});

describe('WebDashboardServer HTTP, OAuth2, SSE, and playback API', () => {
  const setupServer = async ({userInVoice = true} = {}) => {
    const voiceMembers = new Collection<string, {id: string}>(
      userInVoice ? [['user-1', {id: 'user-1'}]] : [],
    );
    const voiceChannel = {
      id: 'vc-1',
      name: 'Lounge',
      type: ChannelType.GuildVoice,
      members: voiceMembers,
    };
    const sharedGuild = {
      id: 'guild-shared',
      name: 'Shared Server',
      iconURL: () => null,
      channels: {
        cache: new Collection([['vc-1', voiceChannel]]),
      },
    };
    const privateGuild = {
      id: 'guild-other',
      name: 'Private Server',
      iconURL: () => null,
      channels: {
        cache: new Collection(),
      },
    };

    const currentSong = makeSong('Never Gonna Give You Up', 'lYBUbBu4W08');
    const queuedSongs = [makeSong('Get Lucky', '4D7u5KF7SP8')];
    const player = {
      status: STATUS.PLAYING,
      voiceConnection: {joinConfig: {channelId: 'vc-1'}},
      loopCurrentSong: false,
      loopCurrentQueue: false,
      getCurrent: vi.fn(() => currentSong),
      getQueue: vi.fn(() => [...queuedSongs]),
      getPosition: vi.fn(() => 42),
      getVolume: vi.fn(() => 85),
      pause: vi.fn(() => {
        player.status = STATUS.PAUSED;
      }),
      play: vi.fn(async () => {
        player.status = STATUS.PLAYING;
      }),
      connect: vi.fn().mockResolvedValue(undefined),
      ensureVoiceConnectionReady: vi.fn().mockResolvedValue(undefined),
      forward: vi.fn(async () => {
        queuedSongs.shift();
      }),
      clear: vi.fn(() => {
        queuedSongs.splice(0);
      }),
    };

    const playerManager = {
      get: vi.fn(() => player),
      getExisting: vi.fn((guildId: string) => (guildId === 'guild-shared' ? player : undefined)),
    };

    const addQueryToQueue = {
      addFromWeb: vi.fn(async ({query}: {query: string}) => {
        queuedSongs.push(makeSong(query, 'newVideo123'));
        return {addedCount: 1, firstSongTitle: query, extraMessage: ''};
      }),
    };

    const client = {
      user: {id: 'bot-app-id'},
      guilds: {
        cache: new Collection([
          ['guild-shared', sharedGuild],
          ['guild-other', privateGuild],
        ]),
      },
    };

    const codeExchanger = vi.fn().mockResolvedValue({
      id: 'user-1',
      username: 'james',
      globalName: 'James',
      avatarUrl: null,
      guildIds: ['guild-shared', 'guild-bot-not-in'],
    });

    const server = new WebDashboardServer(
      client as never,
      playerManager as never,
      addQueryToQueue as never,
      codeExchanger,
    );
    activeServer = server;

    const baseUrl = (await server.start({
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      baseUrl: 'http://127.0.0.1',
      discordClientId: 'bot-app-id',
      discordClientSecret: 'secret',
      sessionSecret: 'test-session-secret',
      secureCookies: false,
      hasExplicitSessionSecret: true,
    }))!;

    const login = async () => {
      const loginRes = await fetch(`${baseUrl}/auth/login`, {redirect: 'manual'});
      expect(loginRes.status).toBe(302);
      const location = new URL(loginRes.headers.get('location')!);
      const state = location.searchParams.get('state')!;
      const stateCookie = extractCookieHeader(loginRes);

      const cbRes = await fetch(`${baseUrl}/auth/callback?code=valid-code&state=${encodeURIComponent(state)}`, {
        redirect: 'manual',
        headers: {cookie: stateCookie},
      });
      expect(cbRes.status).toBe(302);
      expect(cbRes.headers.get('location')).toBe('/');

      const sessionCookie = extractCookieHeader(cbRes);
      const meRes = await fetch(`${baseUrl}/api/me`, {headers: {cookie: sessionCookie}});
      expect(meRes.status).toBe(200);
      const me = await meRes.json() as {
        user: {id: string; displayName: string};
        csrfToken: string;
        guilds: Array<{id: string; name: string}>;
      };

      return {sessionCookie, csrfToken: me.csrfToken, me};
    };

    return {baseUrl, login, player, addQueryToQueue, codeExchanger};
  };

  it('serves dashboard HTML, CSS, and JS and rejects unauthenticated API calls', async () => {
    const {baseUrl} = await setupServer();

    const htmlRes = await fetch(`${baseUrl}/`);
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain('muse-mixed');

    const cssRes = await fetch(`${baseUrl}/app.css`);
    expect(cssRes.status).toBe(200);

    const jsRes = await fetch(`${baseUrl}/app.js`);
    expect(jsRes.status).toBe(200);

    const meRes = await fetch(`${baseUrl}/api/me`);
    expect(meRes.status).toBe(401);
  });

  it('rejects OAuth callback with mismatched state and authenticates shared guilds on valid login', async () => {
    const {baseUrl, login, codeExchanger} = await setupServer();

    const badCb = await fetch(`${baseUrl}/auth/callback?code=abc&state=forged`, {redirect: 'manual'});
    expect(badCb.status).toBe(302);
    expect(badCb.headers.get('location')).toBe('/?auth_error=login_failed');
    expect(codeExchanger).not.toHaveBeenCalled();

    const {sessionCookie, csrfToken, me} = await login();
    expect(me.user.displayName).toBe('James');
    expect(me.guilds.map(g => g.id)).toEqual(['guild-shared']);

    // Rejects access to guilds the user is not in.
    const forbidden = await fetch(`${baseUrl}/api/guilds/guild-other/state`, {
      headers: {cookie: sessionCookie},
    });
    expect(forbidden.status).toBe(403);

    // Rejects POST without CSRF token.
    const noCsrf = await fetch(`${baseUrl}/api/guilds/guild-shared/pause`, {
      method: 'POST',
      headers: {cookie: sessionCookie},
    });
    expect(noCsrf.status).toBe(403);

    // Logout clears session.
    const logoutRes = await fetch(`${baseUrl}/auth/logout`, {
      method: 'POST',
      headers: {cookie: sessionCookie, 'x-csrf-token': csrfToken},
    });
    expect(logoutRes.status).toBe(200);
    const afterLogout = await fetch(`${baseUrl}/api/me`, {headers: {cookie: sessionCookie}});
    expect(afterLogout.status).toBe(401);
  });

  it('supports viewing state, SSE streaming, and play/pause/resume/skip/clear controls when in voice', async () => {
    const {baseUrl, login, player, addQueryToQueue} = await setupServer({userInVoice: true});
    const {sessionCookie, csrfToken} = await login();
    const authHeaders = {
      cookie: sessionCookie,
      'x-csrf-token': csrfToken,
      'content-type': 'application/json',
    };

    const stateRes = await fetch(`${baseUrl}/api/guilds/guild-shared/state`, {
      headers: {cookie: sessionCookie},
    });
    expect(stateRes.status).toBe(200);
    const initialState = await stateRes.json() as {
      status: string;
      playCommandName: string;
      currentTrack: {title: string};
      queue: Array<{title: string}>;
    };
    expect(initialState.status).toBe('playing');
    expect(initialState.playCommandName).toBe('jam');
    expect(initialState.currentTrack.title).toBe('Never Gonna Give You Up');
    expect(initialState.queue.map(t => t.title)).toEqual(['Get Lucky']);

    // Verify SSE initial state event.
    const sseController = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/guilds/guild-shared/events`, {
      headers: {cookie: sessionCookie},
      signal: sseController.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const reader = sseRes.body!.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    expect(firstChunk).toContain('event: state');
    expect(firstChunk).toContain('Never Gonna Give You Up');
    sseController.abort();

    // Play / enqueue.
    const playRes = await fetch(`${baseUrl}/api/guilds/guild-shared/play`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({query: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT', immediate: true}),
    });
    expect(playRes.status).toBe(200);
    expect(addQueryToQueue.addFromWeb).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'user-1',
      query: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
      addToFrontOfQueue: true,
    }));

    // Pause & resume.
    const pauseRes = await fetch(`${baseUrl}/api/guilds/guild-shared/pause`, {method: 'POST', headers: authHeaders});
    expect(pauseRes.status).toBe(200);
    expect(player.pause).toHaveBeenCalledOnce();

    const resumeRes = await fetch(`${baseUrl}/api/guilds/guild-shared/resume`, {method: 'POST', headers: authHeaders});
    expect(resumeRes.status).toBe(200);
    expect(player.play).toHaveBeenCalledOnce();

    // Skip & clear.
    const skipRes = await fetch(`${baseUrl}/api/guilds/guild-shared/skip`, {method: 'POST', headers: authHeaders});
    expect(skipRes.status).toBe(200);
    expect(player.forward).toHaveBeenCalledWith(1);

    const clearRes = await fetch(`${baseUrl}/api/guilds/guild-shared/clear`, {method: 'POST', headers: authHeaders});
    expect(clearRes.status).toBe(200);
    expect(player.clear).toHaveBeenCalledOnce();
  });

  it('blocks playback controls when the signed-in user is not in a voice channel', async () => {
    const {baseUrl, login, player} = await setupServer({userInVoice: false});
    const {sessionCookie, csrfToken} = await login();

    const res = await fetch(`${baseUrl}/api/guilds/guild-shared/pause`, {
      method: 'POST',
      headers: {cookie: sessionCookie, 'x-csrf-token': csrfToken},
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: 'You must be in a voice channel in this server to control playback.',
    });
    expect(player.pause).not.toHaveBeenCalled();
  });

  it('resolves WebDashboardServer cleanly through an Inversify container', () => {
    const testContainer = new Container();
    testContainer.bind(TYPES.Client).toConstantValue({});
    testContainer.bind(TYPES.Managers.Player).toConstantValue({});
    testContainer.bind(TYPES.Services.AddQueryToQueue).toConstantValue({});
    testContainer.bind<WebDashboardServer>(TYPES.Services.WebDashboardServer).to(WebDashboardServer).inSingletonScope();

    const resolved = testContainer.get<WebDashboardServer>(TYPES.Services.WebDashboardServer);
    expect(resolved).toBeInstanceOf(WebDashboardServer);
  });
});
