import 'reflect-metadata';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import type {ChatInputCommandInteraction} from 'discord.js';
import {SlashCommandBuilder} from '@discordjs/builders';

const mocks = vi.hoisted(() => ({
  getGuildSettings: vi.fn(),
  restPut: vi.fn(),
  restSetToken: vi.fn(),
  settingUpdate: vi.fn(),
}));

vi.mock('@discordjs/rest', () => ({
  REST: class {
    setToken(token: string) {
      mocks.restSetToken(token);
      return this;
    }

    put(route: string, options: unknown) {
      return mocks.restPut(route, options);
    }
  },
}));

vi.mock('../src/utils/get-guild-settings.js', () => ({
  getGuildSettings: mocks.getGuildSettings,
}));

vi.mock('../src/utils/db.js', () => ({
  prisma: {
    setting: {
      update: mocks.settingUpdate,
    },
  },
}));

import Config from '../src/commands/config.js';
import Help from '../src/commands/help.js';
import {
  DEFAULT_PLAY_COMMAND_NAME,
  normalizePlayCommandName,
  resolvePlayCommandName,
  serializeCommandsForGuild,
  validatePlayCommandName,
} from '../src/utils/play-command-name.js';
import type Command from '../src/commands/index.js';

const makeSlashCommand = (name: string, description = `${name} command`): Command => ({
  slashCommand: new SlashCommandBuilder().setName(name).setDescription(description),
  execute: vi.fn().mockResolvedValue(undefined),
});

const makeConfigInteraction = (subcommand: string, strings: Record<string, string> = {}) => {
  const reply = vi.fn().mockResolvedValue(undefined);
  const deferReply = vi.fn().mockResolvedValue(undefined);
  const editReply = vi.fn().mockResolvedValue(undefined);

  const interaction = {
    guild: {id: 'guild-1'},
    options: {
      getSubcommand: vi.fn(() => subcommand),
      getString: vi.fn((name: string) => strings[name] ?? null),
    },
    reply,
    deferReply,
    editReply,
  } as unknown as ChatInputCommandInteraction;

  return {interaction, reply, deferReply, editReply};
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getGuildSettings.mockResolvedValue({
    guildId: 'guild-1',
    playlistLimit: 50,
    secondsToWaitAfterQueueEmpties: 30,
    leaveIfNoListeners: true,
    autoAnnounceNextSong: false,
    defaultVolume: 100,
    defaultQueuePageSize: 10,
    turnDownVolumeWhenPeopleSpeak: false,
    turnDownVolumeWhenPeopleSpeakTarget: 20,
    playCommandName: 'play',
  });
  mocks.restPut.mockResolvedValue(undefined);
  mocks.settingUpdate.mockResolvedValue(undefined);
});

describe('play command name helpers', () => {
  it('normalizes whitespace, leading slash, and case', () => {
    expect(normalizePlayCommandName('  /Jam_2-Go  ')).toBe('jam_2-go');
    expect(normalizePlayCommandName('PLAY')).toBe('play');
  });

  it('falls back to play for empty, nullish, or invalid stored values', () => {
    expect(resolvePlayCommandName(undefined)).toBe(DEFAULT_PLAY_COMMAND_NAME);
    expect(resolvePlayCommandName(null)).toBe(DEFAULT_PLAY_COMMAND_NAME);
    expect(resolvePlayCommandName('')).toBe(DEFAULT_PLAY_COMMAND_NAME);
    expect(resolvePlayCommandName('invalid name!')).toBe(DEFAULT_PLAY_COMMAND_NAME);
    expect(resolvePlayCommandName('Spin')).toBe('spin');
  });

  it('validates Discord slash command constraints and rejects collisions with other commands', () => {
    const existing = ['play', 'config', 'help', 'skip', 'queue'];

    expect(validatePlayCommandName('jam', existing)).toBe('jam');
    expect(validatePlayCommandName('/Spin-It_1', existing)).toBe('spin-it_1');
    expect(validatePlayCommandName('play', existing)).toBe('play');

    expect(() => validatePlayCommandName('', existing)).toThrow('1-32 lowercase letters');
    expect(() => validatePlayCommandName('/', existing)).toThrow('1-32 lowercase letters');
    expect(() => validatePlayCommandName('play music', existing)).toThrow('1-32 lowercase letters');
    expect(() => validatePlayCommandName('jam!', existing)).toThrow('1-32 lowercase letters');
    expect(() => validatePlayCommandName('a'.repeat(33), existing)).toThrow('1-32 lowercase letters');

    expect(() => validatePlayCommandName('skip', existing)).toThrow('conflicts with an existing command');
    expect(() => validatePlayCommandName('/CONFIG', existing)).toThrow('conflicts with an existing command');
    expect(() => validatePlayCommandName('help', existing)).toThrow('conflicts with an existing command');
  });

  it('serializes guild commands with the configured play command name without mutating builders', () => {
    const play = makeSlashCommand('play', 'play a song');
    const skip = makeSlashCommand('skip', 'skip a song');

    const serialized = serializeCommandsForGuild([play.slashCommand, skip.slashCommand], 'jam');

    expect(serialized.map(command => command.name)).toEqual(['jam', 'skip']);
    expect(play.slashCommand.name).toBe('play');
    expect(play.slashCommand.toJSON().name).toBe('play');
  });
});

describe('/config set-play-command', () => {
  const makeConfiguredCommand = (registerCommandsOnBot = false) => {
    const command = new Config(
      {DISCORD_TOKEN: 'bot-token', REGISTER_COMMANDS_ON_BOT: registerCommandsOnBot} as never,
      {user: {id: 'app-id'}} as never,
    );
    command.setCommands([
      makeSlashCommand('play', 'play a song'),
      makeSlashCommand('skip', 'skip track'),
      command,
    ]);
    return command;
  };

  it('re-registers guild slash commands and persists the normalized play command name', async () => {
    const configCommand = makeConfiguredCommand(false);
    const {interaction, deferReply, editReply} = makeConfigInteraction('set-play-command', {name: '/Jam'});

    await configCommand.execute(interaction);

    expect(deferReply).toHaveBeenCalledOnce();
    expect(mocks.restSetToken).toHaveBeenCalledWith('bot-token');
    expect(mocks.restPut).toHaveBeenCalledWith(
      '/applications/app-id/guilds/guild-1/commands',
      {
        body: expect.arrayContaining([
          expect.objectContaining({name: 'jam', description: 'play a song'}),
          expect.objectContaining({name: 'skip'}),
          expect.objectContaining({name: 'config'}),
        ]),
      },
    );
    expect(mocks.settingUpdate).toHaveBeenCalledWith({
      where: {guildId: 'guild-1'},
      data: {playCommandName: 'jam'},
    });
    expect(editReply).toHaveBeenCalledWith('👍 play command updated to `/jam`');
  });

  it('allows resetting the play command back to default /play', async () => {
    const configCommand = makeConfiguredCommand(false);
    const {interaction, deferReply, editReply} = makeConfigInteraction('set-play-command', {name: 'play'});

    await configCommand.execute(interaction);

    expect(deferReply).toHaveBeenCalledOnce();
    expect(mocks.restPut).toHaveBeenCalledWith(
      '/applications/app-id/guilds/guild-1/commands',
      {
        body: expect.arrayContaining([
          expect.objectContaining({name: 'play', description: 'play a song'}),
        ]),
      },
    );
    expect(mocks.settingUpdate).toHaveBeenCalledWith({
      where: {guildId: 'guild-1'},
      data: {playCommandName: 'play'},
    });
    expect(editReply).toHaveBeenCalledWith('👍 play command updated to `/play`');
  });

  it('rejects colliding or invalid names before touching Discord or the database', async () => {
    const configCommand = makeConfiguredCommand(false);
    const collision = makeConfigInteraction('set-play-command', {name: 'skip'});

    await expect(configCommand.execute(collision.interaction)).rejects.toThrow('conflicts with an existing command');
    expect(collision.deferReply).not.toHaveBeenCalled();
    expect(mocks.restPut).not.toHaveBeenCalled();
    expect(mocks.settingUpdate).not.toHaveBeenCalled();
  });

  it('rejects per-server changes when REGISTER_COMMANDS_ON_BOT is enabled', async () => {
    const configCommand = makeConfiguredCommand(true);
    const {interaction, deferReply} = makeConfigInteraction('set-play-command', {name: 'jam'});

    await expect(configCommand.execute(interaction)).rejects.toThrow('REGISTER_COMMANDS_ON_BOT');
    expect(deferReply).not.toHaveBeenCalled();
    expect(mocks.restPut).not.toHaveBeenCalled();
    expect(mocks.settingUpdate).not.toHaveBeenCalled();
  });

  it('does not persist the setting when Discord command registration fails', async () => {
    mocks.restPut.mockRejectedValueOnce(new Error('discord rate limit'));
    const configCommand = makeConfiguredCommand(false);
    const {interaction} = makeConfigInteraction('set-play-command', {name: 'jam'});

    await expect(configCommand.execute(interaction)).rejects.toThrow('discord rate limit');
    expect(mocks.settingUpdate).not.toHaveBeenCalled();
  });

  it('shows the configured custom play command in /config get', async () => {
    mocks.getGuildSettings.mockResolvedValue({
      playlistLimit: 50,
      secondsToWaitAfterQueueEmpties: 30,
      leaveIfNoListeners: true,
      autoAnnounceNextSong: false,
      defaultVolume: 100,
      defaultQueuePageSize: 10,
      turnDownVolumeWhenPeopleSpeak: false,
      turnDownVolumeWhenPeopleSpeakTarget: 20,
      playCommandName: 'jam',
    });
    const configCommand = makeConfiguredCommand(false);
    const {interaction, reply} = makeConfigInteraction('get');

    await configCommand.execute(interaction);

    const response = reply.mock.calls[0][0] as {embeds: Array<{toJSON: () => {description?: string}}>};
    expect(response.embeds[0].toJSON().description).toContain('**Play command**: /jam');
  });
});

describe('/help with custom play command', () => {
  it('displays the guild configured play command in the list and usage text', async () => {
    mocks.getGuildSettings.mockResolvedValueOnce({playCommandName: 'jam'});
    const help = new Help({REGISTER_COMMANDS_ON_BOT: false} as never);
    help.setCommands([
      makeSlashCommand('play', 'play a song'),
      makeSlashCommand('skip', 'skip a song'),
      help,
    ]);
    const reply = vi.fn().mockResolvedValue(undefined);
    const interaction = {
      guild: {id: 'guild-1'},
      reply,
    } as unknown as ChatInputCommandInteraction;

    await help.execute(interaction);

    const payload = reply.mock.calls[0][0] as {content: string; ephemeral: boolean};
    expect(payload.ephemeral).toBe(true);
    expect(payload.content).toContain('**/jam** — play a song');
    expect(payload.content).toContain('Add music with `/jam`.');
    expect(payload.content).not.toContain('**/play**');
  });
});
