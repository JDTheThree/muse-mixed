import {ChannelType, type Guild, type VoiceChannel} from 'discord.js';
import type Player from '../services/player.js';
import {MediaSource, STATUS, type QueuedSong} from '../services/player-types.js';

export interface WebTrack {
  readonly title: string;
  readonly artist: string;
  readonly url: string;
  readonly linkUrl: string | null;
  readonly length: number;
  readonly offset: number;
  readonly isLive: boolean;
  readonly thumbnailUrl: string | null;
  readonly requestedBy: string;
  readonly playlistTitle: string | null;
  readonly source: 'youtube' | 'soundcloud' | 'hls';
}

export interface WebVoiceChannel {
  readonly id: string;
  readonly name: string;
}

export interface WebGuildSummary {
  readonly id: string;
  readonly name: string;
  readonly iconUrl: string | null;
  readonly status: 'playing' | 'paused' | 'idle';
  readonly currentTrackTitle: string | null;
}

export interface WebGuildState {
  readonly guildId: string;
  readonly guildName: string;
  readonly guildIconUrl: string | null;
  readonly playCommandName: string;
  readonly status: 'playing' | 'paused' | 'idle';
  readonly connectedVoiceChannel: WebVoiceChannel | null;
  readonly userVoiceChannel: WebVoiceChannel | null;
  readonly positionSeconds: number;
  readonly volume: number;
  readonly loopCurrentSong: boolean;
  readonly loopCurrentQueue: boolean;
  readonly currentTrack: WebTrack | null;
  readonly queue: WebTrack[];
  readonly updatedAt: number;
}

const YOUTUBE_ID_REGEX = /^[\w-]{11}$/;

const toStatusLabel = (status?: STATUS): 'playing' | 'paused' | 'idle' => {
  if (status === STATUS.PLAYING) {
    return 'playing';
  }

  if (status === STATUS.PAUSED) {
    return 'paused';
  }

  return 'idle';
};

const toSourceLabel = (source: MediaSource): 'youtube' | 'soundcloud' | 'hls' => {
  if (source === MediaSource.SoundCloud) {
    return 'soundcloud';
  }

  if (source === MediaSource.HLS) {
    return 'hls';
  }

  return 'youtube';
};

const formatTrackLinkUrl = (song: QueuedSong): string | null => {
  if (song.source === MediaSource.Youtube && YOUTUBE_ID_REGEX.test(song.url)) {
    const timeParam = song.offset > 0 ? `&t=${Math.floor(song.offset)}` : '';
    return `https://www.youtube.com/watch?v=${song.url}${timeParam}`;
  }

  try {
    const parsed = new URL(song.url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
};

export const toWebTrack = (song: QueuedSong): WebTrack => ({
  title: song.title,
  artist: song.artist,
  url: song.url,
  linkUrl: formatTrackLinkUrl(song),
  length: song.length,
  offset: song.offset,
  isLive: song.isLive,
  thumbnailUrl: song.thumbnailUrl,
  requestedBy: song.requestedBy,
  playlistTitle: song.playlist?.title ?? null,
  source: toSourceLabel(song.source),
});

export const findUserVoiceChannel = (guild: Guild, userId: string): VoiceChannel | null => {
  for (const channel of guild.channels.cache.values()) {
    if (channel.type === ChannelType.GuildVoice && channel.members.has(userId)) {
      return channel;
    }
  }

  return null;
};

const findVoiceChannelSummary = (guild: Guild, channelId: string | null | undefined): WebVoiceChannel | null => {
  if (!channelId) {
    return null;
  }

  const channel = guild.channels.cache.get(channelId);
  if (channel && channel.type === ChannelType.GuildVoice) {
    return {id: channel.id, name: channel.name};
  }

  return {id: channelId, name: 'Voice Channel'};
};

const getGuildIconUrl = (guild: Guild): string | null => (
  typeof guild.iconURL === 'function' ? guild.iconURL({size: 64}) : null
);

export const buildGuildSummary = (guild: Guild, player?: Player): WebGuildSummary => ({
  id: guild.id,
  name: guild.name,
  iconUrl: getGuildIconUrl(guild),
  status: toStatusLabel(player?.status),
  currentTrackTitle: player?.getCurrent()?.title ?? null,
});

export const buildGuildStateSnapshot = ({
  guild,
  player,
  userId,
  playCommandName,
}: {
  guild: Guild;
  player?: Player;
  userId: string;
  playCommandName: string;
}): WebGuildState => {
  const current = player?.getCurrent() ?? null;
  const upcoming = player?.getQueue() ?? [];
  const connectedChannelId = player?.voiceConnection?.joinConfig.channelId ?? null;
  const userVoice = findUserVoiceChannel(guild, userId);

  return {
    guildId: guild.id,
    guildName: guild.name,
    guildIconUrl: getGuildIconUrl(guild),
    playCommandName,
    status: toStatusLabel(player?.status),
    connectedVoiceChannel: findVoiceChannelSummary(guild, connectedChannelId),
    userVoiceChannel: userVoice ? {id: userVoice.id, name: userVoice.name} : null,
    positionSeconds: player ? Math.max(0, Math.floor(player.getPosition())) : 0,
    volume: player?.getVolume() ?? 100,
    loopCurrentSong: Boolean(player?.loopCurrentSong),
    loopCurrentQueue: Boolean(player?.loopCurrentQueue),
    currentTrack: current ? toWebTrack(current) : null,
    queue: upcoming.map(toWebTrack),
    updatedAt: Date.now(),
  };
};
