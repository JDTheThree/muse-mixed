import crypto from 'node:crypto';

export interface WebDashboardConfig {
  readonly enabled: boolean;
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly discordClientId: string;
  readonly discordClientSecret: string;
  readonly sessionSecret: string;
  readonly secureCookies: boolean;
  readonly hasExplicitSessionSecret: boolean;
}

const DEFAULT_WEB_PORT = 3000;
const DEFAULT_WEB_HOST = '0.0.0.0';

const nonEmpty = (value?: string): string | undefined => {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
};

export const loadWebDashboardConfig = (
  env: NodeJS.ProcessEnv = process.env,
  fallbackClientId = '',
): WebDashboardConfig => {
  const enabled = env.WEB_ENABLED === 'true';
  const host = nonEmpty(env.WEB_HOST) ?? DEFAULT_WEB_HOST;
  const rawPort = nonEmpty(env.WEB_PORT);
  const parsedPort = rawPort ? Number.parseInt(rawPort, 10) : DEFAULT_WEB_PORT;

  if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65_535) {
    throw new Error('Invalid WEB_PORT: value must be an integer between 0 and 65535.');
  }

  const defaultBaseUrl = `http://localhost:${parsedPort}`;
  const baseUrl = (nonEmpty(env.WEB_BASE_URL) ?? defaultBaseUrl).replace(/\/+$/, '');
  const discordClientId = nonEmpty(env.DISCORD_CLIENT_ID) ?? nonEmpty(fallbackClientId) ?? '';
  const discordClientSecret = nonEmpty(env.DISCORD_CLIENT_SECRET) ?? '';
  const explicitSecret = nonEmpty(env.WEB_SESSION_SECRET);
  const sessionSecret = explicitSecret ?? crypto.randomBytes(32).toString('hex');

  if (enabled) {
    if (!discordClientId) {
      throw new Error('WEB_ENABLED=true requires DISCORD_CLIENT_ID (or a logged-in Discord bot client).');
    }

    if (!discordClientSecret) {
      throw new Error('WEB_ENABLED=true requires DISCORD_CLIENT_SECRET for Discord OAuth2.');
    }
  }

  return {
    enabled,
    host,
    port: parsedPort,
    baseUrl,
    discordClientId,
    discordClientSecret,
    sessionSecret,
    secureCookies: baseUrl.startsWith('https://'),
    hasExplicitSessionSecret: Boolean(explicitSecret),
  };
};
