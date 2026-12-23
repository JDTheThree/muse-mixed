import 'reflect-metadata';
import {Collection} from 'discord.js';
import {promises as fs} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {PassThrough, Readable} from 'node:stream';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
  execa: vi.fn(),
  ffmpeg: vi.fn(),
  getGuildSettings: vi.fn(),
  createAudioPlayer: vi.fn(),
  createAudioResource: vi.fn(),
  entersState: vi.fn(),
  joinVoiceChannel: vi.fn(),
}));

vi.mock('execa', () => ({execa: mocks.execa}));
vi.mock('fluent-ffmpeg', () => ({default: mocks.ffmpeg}));
vi.mock('../src/utils/get-guild-settings.js', () => ({getGuildSettings: mocks.getGuildSettings}));
vi.mock('../src/utils/build-embed.js', () => ({
  buildPlayingMessageEmbed: vi.fn(() => ({title: 'playing'})),
  buildQueueEmbed: vi.fn(() => ({title: 'queue'})),
}));
vi.mock('../src/services/file-cache.js', () => ({default: class {}}));
vi.mock('@discordjs/voice', () => ({
  AudioPlayerStatus: {Idle: 'idle', Playing: 'playing'},
  VoiceConnectionDisconnectReason: {WebSocketClose: 'websocket-close'},
  VoiceConnectionStatus: {
    Connecting: 'connecting',
    Disconnected: 'disconnected',
    Destroyed: 'destroyed',
    Ready: 'ready',
    Signalling: 'signalling',
  },
  NetworkingStatusCode: {0: 'OpeningWs', 2: 'UdpHandshaking'},
  StreamType: {WebmOpus: 'webm-opus'},
  createAudioPlayer: mocks.createAudioPlayer,
  createAudioResource: mocks.createAudioResource,
  entersState: mocks.entersState,
  joinVoiceChannel: mocks.joinVoiceChannel,
}));
vi.mock('prism-media', async () => {
  const {Transform: NodeTransform} = await import('node:stream');

  return {
    default: {
      opus: {
        WebmDemuxer: class extends NodeTransform {
          _transform(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
            if (chunk.includes(1)) {
              this.push(Buffer.from([0xf8, 0xff, 0xfe]));
            }

            done();
          }
        },
      },
    },
  };
});

import Player, {MediaSource, type QueuedSong, type SongMetadata, STATUS} from '../src/services/player.js';
import AddQueryToQueue from '../src/services/add-query-to-queue.js';

const ORIGINAL_TIMING_LOGS = process.env.PLAYBACK_TIMING_LOGS;
let tempDirs: string[] = [];

const makeFfmpegCommand = () => {
  const handlers = new Map<string, (...args: unknown[]) => void>();
  const command = {
    audioBitrate: vi.fn(() => command),
    audioCodec: vi.fn(() => command),
    inputOptions: vi.fn(() => command),
    kill: vi.fn(),
    noVideo: vi.fn(() => command),
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      handlers.set(event, handler);
      return command;
    }),
    outputFormat: vi.fn(() => command),
    outputOptions: vi.fn(() => command),
    pipe: vi.fn((destination: {end(): void; write(chunk: Buffer): void}) => {
      destination.write(Buffer.from([1, 2, 3]));
      destination.end();
      handlers.get('end')?.();
      return destination;
    }),
  };
  return command;
};

const makeSong = (title: string, url: string): SongMetadata => ({
  title,
  artist: 'Artist',
  url,
  length: 120,
  offset: 0,
  playlist: null,
  isLive: false,
  thumbnailUrl: null,
  source: MediaSource.Youtube,
});

const makeQueuedSong = (title: string, url = 'abcdefghijk'): QueuedSong => ({
  ...makeSong(title, url),
  addedInChannelId: 'text-1',
  requestedBy: 'user-1',
});

beforeEach(() => {
  mocks.execa.mockReset();
  mocks.ffmpeg.mockReset();
  mocks.ffmpeg.mockImplementation(() => makeFfmpegCommand());
  mocks.getGuildSettings.mockReset();
  mocks.getGuildSettings.mockResolvedValue({playlistLimit: 50, secondsToWaitAfterQueueEmpties: 0});
  tempDirs = [];
  delete process.env.PLAYBACK_TIMING_LOGS;
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (ORIGINAL_TIMING_LOGS === undefined) {
    delete process.env.PLAYBACK_TIMING_LOGS;
  } else {
    process.env.PLAYBACK_TIMING_LOGS = ORIGINAL_TIMING_LOGS;
  }

  await Promise.all(tempDirs.map(async dir => fs.rm(dir, {recursive: true, force: true})));
});

describe('direct local cache streaming bypass', () => {
  it('streams valid cached webm/opus files directly without spawning ffmpeg and falls back to ffmpeg on seek', async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'muse-direct-cache-'));
    tempDirs.push(dir);
    const cachedFile = path.join(dir, 'track.webm');
    await fs.writeFile(cachedFile, Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3]));
    process.env.PLAYBACK_TIMING_LOGS = 'true';
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const player = new Player({
      getEntryFor: vi.fn().mockResolvedValue({generation: 'gen-1', path: cachedFile}),
    } as never, 'guild-1');
    const getStream = (player as unknown as {
      getStream(song: QueuedSong, options?: {seek?: number; to?: number}): Promise<Readable>;
    }).getStream.bind(player);

    const directStream = await getStream(makeQueuedSong('Cached Track'), {seek: 0, to: 120});
    expect(mocks.ffmpeg).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[timing] stream guild=guild-1 media=youtube=abcdefghijk source=cache-direct'));
    directStream.destroy();

    const seekStream = await getStream(makeQueuedSong('Cached Track'), {seek: 30, to: 120});
    expect(mocks.ffmpeg).toHaveBeenCalledOnce();
    expect(mocks.ffmpeg).toHaveBeenCalledWith(cachedFile);
    seekStream.destroy();
  });

  it('invalidates a corrupt real cached file with no playable Opus packets and retries remotely', async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'muse-corrupt-cache-'));
    tempDirs.push(dir);
    const corruptFile = path.join(dir, 'corrupt.webm');
    // Contains no byte `1`, so the mock WebmDemuxer emits no playable Opus packets before EOF.
    await fs.writeFile(corruptFile, Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));

    mocks.execa.mockResolvedValue({
      stdout: JSON.stringify({
        url: 'https://media.example/fresh.webm',
        ext: 'webm',
        acodec: 'opus',
        http_headers: {'User-Agent': 'Test'},
      }),
    });

    const invalidate = vi.fn().mockResolvedValue(undefined);
    const getEntryFor = vi.fn()
      .mockResolvedValueOnce({generation: 'bad-gen', path: corruptFile})
      .mockResolvedValueOnce(null);

    const player = new Player({
      getEntryFor,
      invalidate,
      createWriteStream: vi.fn(() => new PassThrough()),
    } as never, 'guild-1');
    const stream = await (player as unknown as {
      getStream(song: QueuedSong, options?: {seek?: number; to?: number}): Promise<Readable>;
    }).getStream(makeQueuedSong('Corrupt Track'), {seek: 0, to: 120});

    expect(invalidate).toHaveBeenCalledWith(expect.any(String), 'bad-gen');
    expect(mocks.ffmpeg).toHaveBeenCalledOnce();
    expect(mocks.ffmpeg).toHaveBeenCalledWith('https://media.example/fresh.webm');
    stream.destroy();
  });
});

describe('non-blocking playlist SponsorBlock startup', () => {
  it('starts playback as soon as track #1 SponsorBlock finishes while trimming remaining playlist tracks in the background', async () => {
    process.env.PLAYBACK_TIMING_LOGS = 'true';
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    let resolveTrack2!: (segments: Array<{startTime: number; endTime: number}>) => void;
    let resolveTrack3!: (segments: Array<{startTime: number; endTime: number}>) => void;
    const track2Promise = new Promise<Array<{startTime: number; endTime: number}>>(resolve => {
      resolveTrack2 = resolve;
    });
    const track3Promise = new Promise<Array<{startTime: number; endTime: number}>>(resolve => {
      resolveTrack3 = resolve;
    });

    const getSegments = vi.fn(async (videoId: string) => {
      if (videoId === 'track1aaaaa') {
        return [{startTime: 0, endTime: 10}];
      }

      if (videoId === 'track2bbbbb') {
        return track2Promise;
      }

      return track3Promise;
    });

    const songs = [
      makeSong('Track 1', 'track1aaaaa'),
      makeSong('Track 2', 'track2bbbbb'),
      makeSong('Track 3', 'track3ccccc'),
    ];

    const player = new Player({getEntryFor: vi.fn().mockResolvedValue(null)} as never, 'guild-1');
    vi.spyOn(player, 'connect').mockImplementation(async () => {
      player.voiceConnection = {state: {status: 'ready'}} as never;
    });
    vi.spyOn(player, 'prepareAudio').mockImplementation(() => undefined);
    const play = vi.spyOn(player, 'play').mockImplementation(async () => {
      player.status = STATUS.PLAYING;
    });

    const cache = {
      wrap: vi.fn(async (loader: () => Promise<unknown>) => loader()),
    };
    const service = new AddQueryToQueue(
      {getSongs: vi.fn().mockResolvedValue([songs, ''])} as never,
      {get: () => player} as never,
      {ENABLE_SPONSORBLOCK: true, SPONSORBLOCK_TIMEOUT: 5} as never,
      cache as never,
      {attachToReply: vi.fn().mockResolvedValue(undefined)} as never,
    );
    Object.assign(service, {sponsorBlock: {getSegments}});

    const members = new Collection<string, {id: string; user: {bot: boolean}}>([
      ['user-1', {id: 'user-1', user: {bot: false}}],
    ]);
    const voiceChannel = {
      id: 'vc-1',
      type: 2,
      members,
    };
    const interaction = {
      guild: {
        id: 'guild-1',
        channels: {cache: new Collection([['vc-1', voiceChannel]])},
      },
      channel: {id: 'text-1'},
      member: {
        user: {id: 'user-1', bot: false},
        voice: {channel: voiceChannel},
      },
      deferReply: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue({id: 'msg-1'}),
    };

    // addToQueue must resolve immediately without waiting for track 2 / track 3 SponsorBlock.
    await service.addToQueue({
      query: 'https://youtube.com/playlist?list=PL123',
      addToFrontOfQueue: false,
      shuffleAdditions: false,
      shouldSplitChapters: false,
      skipCurrentTrack: false,
      interaction: interaction as never,
    });

    expect(play).toHaveBeenCalledOnce();
    expect(player.getCurrent()).toMatchObject({title: 'Track 1', offset: 10, length: 110});
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[timing] play source=discord guild=guild-1 tracks=3'));

    // Now finish background SponsorBlock lookups and verify queued entries are updated in place.
    resolveTrack2([{startTime: 0, endTime: 15}]);
    resolveTrack3([{startTime: 100, endTime: 120}]);

    await vi.waitFor(() => {
      expect(player.getQueue()[0]).toMatchObject({title: 'Track 2', offset: 15, length: 105});
      expect(player.getQueue()[1]).toMatchObject({title: 'Track 3', offset: 0, length: 100});
    });
  });
});
