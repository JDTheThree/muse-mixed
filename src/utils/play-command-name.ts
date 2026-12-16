import type Command from '../commands/index.js';

export const DEFAULT_PLAY_COMMAND_NAME = 'play';
export const MAX_PLAY_COMMAND_NAME_LENGTH = 32;

// Matches Discord's CHAT_INPUT command name specification (1-32 lowercase characters).
const DISCORD_COMMAND_NAME_REGEX = /^[\p{Ll}\p{Lm}\p{Lo}\p{N}\p{sc=Deva}\p{sc=Thai}_-]{1,32}$/u;

export const normalizePlayCommandName = (rawName: string): string =>
  rawName.trim().replace(/^\//, '').toLowerCase();

export const isValidPlayCommandName = (name: string): boolean =>
  DISCORD_COMMAND_NAME_REGEX.test(name);

export const resolvePlayCommandName = (playCommandName?: string | null): string => {
  if (typeof playCommandName !== 'string') {
    return DEFAULT_PLAY_COMMAND_NAME;
  }

  const normalized = normalizePlayCommandName(playCommandName);
  return isValidPlayCommandName(normalized) ? normalized : DEFAULT_PLAY_COMMAND_NAME;
};

export const validatePlayCommandName = (
  rawName: string,
  existingCommandNames: Iterable<string>,
): string => {
  const normalized = normalizePlayCommandName(rawName);

  if (!isValidPlayCommandName(normalized)) {
    throw new Error('Play command name must be 1-32 lowercase letters, numbers, hyphens, or underscores.');
  }

  const reservedNames = new Set<string>();
  for (const name of existingCommandNames) {
    const normalizedExisting = name.trim().toLowerCase();
    if (normalizedExisting && normalizedExisting !== DEFAULT_PLAY_COMMAND_NAME) {
      reservedNames.add(normalizedExisting);
    }
  }

  if (reservedNames.has(normalized)) {
    throw new Error(`Cannot use "/${normalized}" because it conflicts with an existing command.`);
  }

  return normalized;
};

export const serializeCommandsForGuild = (
  commands: Array<Command['slashCommand']>,
  playCommandName?: string | null,
) => {
  const effectivePlayCommandName = resolvePlayCommandName(playCommandName);

  return commands.map(command => {
    const serialized = command.toJSON();
    if (serialized.name === DEFAULT_PLAY_COMMAND_NAME && effectivePlayCommandName !== DEFAULT_PLAY_COMMAND_NAME) {
      return {
        ...serialized,
        name: effectivePlayCommandName,
      };
    }

    return serialized;
  });
};
