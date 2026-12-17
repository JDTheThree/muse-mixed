import {ChannelType, ChatInputCommandInteraction, Guild, GuildMember, GuildTextBasedChannel, VoiceChannel, escapeMarkdown} from 'discord.js';
import {inject, injectable} from 'inversify';
import shuffle from 'array-shuffle';
import uniqueSongs from '../utils/unique-songs.js';
import {TYPES} from '../types.js';
import GetSongs from '../services/get-songs.js';
import {MediaSource, SongMetadata, STATUS} from './player.js';
import SessionPlayer from './session-player.js';
import PlayerManager from '../managers/player.js';
import {getMemberVoiceChannel, getMostPopularVoiceChannel} from '../utils/channels.js';
import {getGuildSettings} from '../utils/get-guild-settings.js';
import {SponsorBlock} from 'sponsorblock-api';
import Config from './config.js';
import KeyValueCacheProvider from './key-value-cache.js';
import {ONE_HOUR_IN_SECONDS} from '../utils/constants.js';
import formatSongReply from '../utils/format-song-reply.js';

const isSameQueueEntry = (capturedId: number | null, currentId: number | null) => (
  capturedId !== null && capturedId === currentId
);

const normalizeSkipError = (error: unknown) => (
  error instanceof Error && error.message === 'No songs in queue to forward to.'
    ? new Error('no song to skip to')
    : error
);

@injectable()
export default class AddQueryToQueue {
  private readonly sponsorBlock?: SponsorBlock;
  private sponsorBlockDisabledUntil?: Date;
  private readonly sponsorBlockTimeoutDelay;
  private readonly cache: KeyValueCacheProvider;

  constructor(@inject(TYPES.Services.GetSongs) private readonly getSongs: GetSongs,
    @inject(TYPES.Managers.Player) private readonly playerManager: PlayerManager,
    @inject(TYPES.Config) private readonly config: Config,
    @inject(TYPES.KeyValueCache) cache: KeyValueCacheProvider,
    @inject(TYPES.Services.SessionPlayer) private readonly sessionPlayer: SessionPlayer) {
    this.sponsorBlockTimeoutDelay = config.SPONSORBLOCK_TIMEOUT;
    this.sponsorBlock = config.ENABLE_SPONSORBLOCK
      ? new SponsorBlock('muse-sb-integration') // UserID matters only for submissions
      : undefined;
    this.cache = cache;
  }

  public async addToQueue({
    query,
    addToFrontOfQueue,
    shuffleAdditions,
    shouldSplitChapters,
    skipCurrentTrack,
    interaction,
  }: {
    query: string;
    addToFrontOfQueue: boolean;
    shuffleAdditions: boolean;
    shouldSplitChapters: boolean;
    skipCurrentTrack: boolean;
    interaction: ChatInputCommandInteraction;
  }): Promise<void> {
    const guildId = interaction.guild!.id;
    const player = this.playerManager.get(guildId);
    const currentQueueEntryId = player.getCurrentQueueEntryId();
    const wasPlayingSong = currentQueueEntryId !== null;

    const [targetVoiceChannel] = getMemberVoiceChannel(interaction.member as GuildMember) ?? getMostPopularVoiceChannel(interaction.guild!);

    // Acknowledge before database work can exhaust Discord's response window.
    await interaction.deferReply({ephemeral: false});

    const needsConnection = player.voiceConnection === null;
    const savedCurrent = player.getCurrent();
    let connectionPromise: Promise<void> | undefined;
    if (needsConnection) {
      // Overlap Discord's voice handshake with song resolution to cut cold-start latency.
      connectionPromise = player.connect(targetVoiceChannel);
      void connectionPromise.catch(() => undefined);
      if (savedCurrent) {
        player.prepareAudio(savedCurrent);
      }
    }

    let newSongs: SongMetadata[];
    let extraMsg: string;
    try {
      const {playlistLimit} = await getGuildSettings(guildId);
      [newSongs, extraMsg] = await this.getSongs.getSongs(query, playlistLimit, shouldSplitChapters);

      if (newSongs.length === 0) {
        throw new Error('no songs found');
      }

      if (shuffleAdditions) {
        newSongs = shuffle(uniqueSongs(newSongs));
      }

      if (this.config.ENABLE_SPONSORBLOCK) {
        newSongs = await Promise.all(newSongs.map(this.skipNonMusicSegments.bind(this)));
      }
    } catch (error: unknown) {
      if (needsConnection && !savedCurrent) {
        player.disconnect();
      }

      throw error;
    }

    const queuedSongs = newSongs.map(song => ({
      ...song,
      addedInChannelId: interaction.channel!.id,
      requestedBy: interaction.member!.user.id,
    }));
    if (needsConnection) {
      // Resolve audio during any remaining voice handshake without changing the saved queue.
      if (!savedCurrent) {
        player.prepareAudio(queuedSongs[0]);
      }

      await connectionPromise;
    } else {
      // Let an existing session recover without changing its channel or paused state.
      await player.ensureVoiceConnectionReady({disconnectOnTimeout: true});
    }

    queuedSongs.forEach((song, index) => {
      player.add(song, {immediate: addToFrontOfQueue, immediateOffset: index});
    });

    const firstSong = newSongs[0];

    let statusMsg = '';

    if (needsConnection) {
      // Resume / start playback
      await player.play();

      if (wasPlayingSong) {
        statusMsg = 'resuming playback';
      }
    } else if (player.status === STATUS.IDLE) {
      // Player is idle, start playback instead
      await player.play();
    }

    if (!player.getCurrent()) {
      throw new Error('no playable songs found');
    }

    let didSkipCurrentTrack = false;
    if (skipCurrentTrack && isSameQueueEntry(currentQueueEntryId, player.getCurrentQueueEntryId())) {
      try {
        await player.forward(1);
        didSkipCurrentTrack = true;
      } catch (error: unknown) {
        throw normalizeSkipError(error);
      }
    }

    extraMsg = [statusMsg, extraMsg].filter(Boolean).join(', ');
    if (extraMsg !== '') {
      extraMsg = ` (${extraMsg})`;
    }

    const title = escapeMarkdown(firstSong.title);
    const responseContent = (publicationWarning = '') => {
      const suffix = `${didSkipCurrentTrack ? ' and current track skipped' : ''}${extraMsg}${publicationWarning}`;
      return newSongs.length === 1
        ? formatSongReply(title, 'u betcha, **', `** added to the${addToFrontOfQueue ? ' front of the' : ''} queue${suffix}`)
        : formatSongReply(title, 'u betcha, **', `** and ${newSongs.length - 1} other songs were added to the queue${suffix}`);
    };

    const receipt = interaction.editReply({content: responseContent(), allowedMentions: {parse: []}});
    // Capture this session before the reply resolves, so a delayed Discord
    // response cannot move a later session's player onto an older request.
    const publication = this.sessionPlayer.attachToReply(player, interaction.channel as GuildTextBasedChannel, receipt).then(() => '', () => {
      // The tracks have already been added. A Discord/persistence failure must
      // not make the requester retry and accidentally enqueue them twice.
      console.warn(`Could not publish the session player for guild ${guildId}.`);
      return '\nThe player card could not be shown. Check my channel permissions, then use /now-playing.';
    });

    await receipt;
    const publicationWarning = await publication;
    if (publicationWarning) {
      await interaction.editReply({content: responseContent(publicationWarning), allowedMentions: {parse: []}});
    }
  }

  public async addFromWeb({
    guild,
    userId,
    query,
    addToFrontOfQueue = false,
    shuffleAdditions = false,
    shouldSplitChapters = false,
    skipCurrentTrack = false,
  }: {
    guild: Guild;
    userId: string;
    query: string;
    addToFrontOfQueue?: boolean;
    shuffleAdditions?: boolean;
    shouldSplitChapters?: boolean;
    skipCurrentTrack?: boolean;
  }): Promise<{addedCount: number; firstSongTitle: string; extraMessage: string}> {
    const trimmedQuery = query.trim();
    if (!trimmedQuery) {
      throw new Error('query cannot be empty');
    }

    const targetVoiceChannel = this.findUserVoiceChannel(guild, userId);
    if (!targetVoiceChannel) {
      throw new Error('gotta be in a voice channel');
    }

    const guildId = guild.id;
    const player = this.playerManager.get(guildId);
    const currentQueueEntryId = player.getCurrentQueueEntryId();
    const needsConnection = player.voiceConnection === null;
    const savedCurrent = player.getCurrent();
    let connectionPromise: Promise<void> | undefined;
    if (needsConnection) {
      connectionPromise = player.connect(targetVoiceChannel);
      void connectionPromise.catch(() => undefined);
      if (savedCurrent) {
        player.prepareAudio(savedCurrent);
      }
    }

    let newSongs: SongMetadata[];
    let extraMsg: string;
    try {
      const {playlistLimit} = await getGuildSettings(guildId);
      [newSongs, extraMsg] = await this.getSongs.getSongs(trimmedQuery, playlistLimit, shouldSplitChapters);
      if (newSongs.length === 0) {
        throw new Error('no songs found');
      }

      if (shuffleAdditions) {
        newSongs = shuffle(uniqueSongs(newSongs));
      }

      if (this.config.ENABLE_SPONSORBLOCK) {
        newSongs = await Promise.all(newSongs.map(this.skipNonMusicSegments.bind(this)));
      }
    } catch (error: unknown) {
      if (needsConnection && !savedCurrent) {
        player.disconnect();
      }

      throw error;
    }

    const queuedSongs = newSongs.map(song => ({
      ...song,
      addedInChannelId: targetVoiceChannel.id,
      requestedBy: userId,
    }));

    if (needsConnection) {
      if (!savedCurrent) {
        player.prepareAudio(queuedSongs[0]);
      }

      await connectionPromise;
    } else {
      await player.ensureVoiceConnectionReady({disconnectOnTimeout: true});
    }

    queuedSongs.forEach((song, index) => {
      player.add(song, {immediate: addToFrontOfQueue, immediateOffset: index});
    });

    if (needsConnection || player.status === STATUS.IDLE) {
      await player.play();
    }

    if (!player.getCurrent()) {
      throw new Error('no playable songs found');
    }

    if (skipCurrentTrack && isSameQueueEntry(currentQueueEntryId, player.getCurrentQueueEntryId())) {
      try {
        await player.forward(1);
      } catch (error: unknown) {
        throw normalizeSkipError(error);
      }
    }

    return {
      addedCount: newSongs.length,
      firstSongTitle: newSongs[0].title,
      extraMessage: extraMsg,
    };
  }

  private findUserVoiceChannel(guild: Guild, userId: string): VoiceChannel | null {
    for (const channel of guild.channels.cache.values()) {
      if (channel.type === ChannelType.GuildVoice && channel.members.has(userId)) {
        return channel;
      }
    }

    return null;
  }

  private async skipNonMusicSegments(song: SongMetadata) {
    if (!this.sponsorBlock
          || (this.sponsorBlockDisabledUntil && new Date() < this.sponsorBlockDisabledUntil)
          || song.source !== MediaSource.Youtube
          || !song.url) {
      return song;
    }

    try {
      const segments = await this.cache.wrap(
        async () => {
          try {
            return await this.sponsorBlock?.getSegments(song.url, ['music_offtopic']) ?? [];
          } catch (error: unknown) {
            const status = typeof error === 'object' && error !== null && 'status' in error
              ? (error as {status?: number}).status
              : undefined;
            if (status === 404 || (error instanceof Error && error.message.includes('404'))) {
              return [];
            }

            throw error;
          }
        },
        {
          key: song.url, // Value is too short for hashing
          expiresIn: ONE_HOUR_IN_SECONDS,
        },
      ) ?? [];
      const originalStart = song.offset;
      const originalEnd = song.offset + song.length;
      const skipSegments = segments
        .filter(({startTime, endTime}) => endTime > originalStart && startTime < originalEnd)
        .sort((a, b) => a.startTime - b.startTime)
        .reduce((acc: Array<{startTime: number; endTime: number}>, {startTime, endTime}) => {
          const previousSegment = acc[acc.length - 1];
          // If segments overlap merge
          if (previousSegment && previousSegment.endTime > startTime) {
            acc[acc.length - 1].endTime = Math.max(previousSegment.endTime, endTime);
          } else {
            acc.push({startTime, endTime});
          }

          return acc;
        }, []);

      const intro = skipSegments[0];
      const outro = skipSegments.at(-1);
      // SponsorBlock timestamps refer to the full source, including when this
      // queue entry is only a chapter. Clamp both trims to that entry's interval.
      const start = intro && intro.startTime <= originalStart + 2
        ? Math.min(originalEnd, Math.max(originalStart, Math.floor(intro.endTime)))
        : originalStart;
      const end = outro && outro.endTime >= originalEnd - 2
        ? Math.max(start, Math.min(originalEnd, outro.startTime))
        : originalEnd;
      song.offset = start;
      song.length = Math.max(0, end - start);

      return song;
    } catch (e) {
      if (!(e instanceof Error)) {
        console.error('Unexpected event occurred while fetching skip segments : ', e);
        return song;
      }

      const status = 'status' in e ? (e as {status?: number}).status : undefined;
      if (status !== 404 && !e.message.includes('404')) {
        // Don't log 404 response, it just means that there are no segments for given video
        console.warn(`Could not fetch skip segments for "${song.url}" :`, e);
      }

      if (status === 504 || e.message.includes('504')) {
        // Stop fetching SponsorBlock data when servers are down
        this.sponsorBlockDisabledUntil = new Date(new Date().getTime() + (this.sponsorBlockTimeoutDelay * 60_000));
      }

      return song;
    }
  }
}
