import {URL} from 'node:url';
import got from 'got';
import {MediaSource, type QueuedPlaylist, type SongMetadata} from '../services/player-types.js';
import type {SpotifyTrack} from '../services/spotify-api.js';
import {parseTime} from './time.js';

export type SpotifyResourceType = 'track' | 'playlist' | 'album' | 'artist';

export interface ParsedSpotifyUrl {
  readonly type: SpotifyResourceType;
  readonly id: string;
  readonly canonicalUrl: string;
  readonly embedUrl: string;
}

export interface OdesliResolution {
  readonly youtubeMusicUrl: string | null;
  readonly title?: string;
  readonly artist?: string;
  readonly thumbnailUrl?: string;
}

export interface SpotifyEmbedResult {
  readonly tracks: SpotifyTrack[];
  readonly playlist?: QueuedPlaylist;
}

interface OdesliPlatformLink {
  readonly url?: string;
  readonly entityUniqueId?: string;
}

interface OdesliEntity {
  readonly title?: string;
  readonly artistName?: string;
  readonly thumbnailUrl?: string;
}

interface OdesliResponse {
  readonly entityUniqueId?: string;
  readonly linksByPlatform?: {
    readonly youtubeMusic?: OdesliPlatformLink;
    readonly spotify?: OdesliPlatformLink;
  };
  readonly entitiesByUniqueId?: Record<string, OdesliEntity | undefined>;
}

interface EmbedArtist {
  readonly name?: string;
}

interface EmbedTrackItem {
  readonly title?: string;
  readonly name?: string;
  readonly subtitle?: string;
  readonly duration?: number;
  readonly artists?: readonly EmbedArtist[];
}

interface EmbedEntity {
  readonly type?: string;
  readonly name?: string;
  readonly title?: string;
  readonly subtitle?: string;
  readonly duration?: number;
  readonly artists?: readonly EmbedArtist[];
  readonly trackList?: readonly EmbedTrackItem[];
}

interface SpotifyEmbedNextData {
  readonly props?: {
    readonly pageProps?: {
      readonly state?: {
        readonly data?: {
          readonly entity?: EmbedEntity;
        };
      };
    };
  };
}

const ODESLI_API_URL = 'https://api.song.link/v1-alpha.1/links';
const YTMUSIC_SEARCH_URL = 'https://music.youtube.com/youtubei/v1/search?prettyPrint=false';
const YTMUSIC_SONGS_FILTER_PARAMS = 'EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D';
const YTMUSIC_DURATION_MATCH_TOLERANCE_SECONDS = 15;
const YTMUSIC_TOP_CANDIDATES_LIMIT = 5;
const REQUEST_TIMEOUT_MS = 10_000;
const SPOTIFY_RESOURCE_TYPES = new Set<string>(['track', 'playlist', 'album', 'artist']);
const NEXT_DATA_SCRIPT_REGEX = /<script\b[^>]*\bid=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i;
const DURATION_TEXT_REGEX = /^\d+(?::\d{2})+$/;
const YOUTUBE_VIDEO_ID_REGEX = /^[\w-]{11}$/;

export interface YouTubeMusicCandidate {
  readonly videoId: string;
  readonly title: string;
  readonly artist: string;
  readonly lengthSeconds: number;
  readonly thumbnailUrl: string | null;
}

interface YtMusicTextRun {
  readonly text?: string;
}

interface YtMusicFlexColumn {
  readonly musicResponsiveListItemFlexColumnRenderer?: {
    readonly text?: {
      readonly runs?: readonly YtMusicTextRun[];
    };
  };
}

interface YtMusicListItemRenderer {
  readonly playlistItemData?: {
    readonly videoId?: string;
  };
  readonly overlay?: {
    readonly musicItemThumbnailOverlayRenderer?: {
      readonly content?: {
        readonly musicPlayButtonRenderer?: {
          readonly playNavigationEndpoint?: {
            readonly watchEndpoint?: {
              readonly videoId?: string;
            };
          };
        };
      };
    };
  };
  readonly flexColumns?: readonly YtMusicFlexColumn[];
  readonly thumbnail?: {
    readonly musicThumbnailRenderer?: {
      readonly thumbnail?: {
        readonly thumbnails?: ReadonlyArray<{readonly url?: string}>;
      };
    };
  };
}

interface YtMusicSearchResponse {
  readonly contents?: {
    readonly tabbedSearchResultsRenderer?: {
      readonly tabs?: ReadonlyArray<{
        readonly tabRenderer?: {
          readonly content?: {
            readonly sectionListRenderer?: {
              readonly contents?: ReadonlyArray<{
                readonly musicShelfRenderer?: {
                  readonly contents?: ReadonlyArray<{
                    readonly musicResponsiveListItemRenderer?: YtMusicListItemRenderer;
                  }>;
                };
              }>;
            };
          };
        };
      }>;
    };
  };
}

const parsePositiveDurationMs = (value?: number): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;

export const hasOdesliApiKey = (): boolean => Boolean(process.env.ODESLI_API_KEY?.trim());

const isSpotifyResourceType = (value: string): value is SpotifyResourceType =>
  SPOTIFY_RESOURCE_TYPES.has(value);

const cleanText = (value?: string): string =>
  (value ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();

const extractArtistText = (item: {
  readonly artists?: readonly EmbedArtist[];
  readonly subtitle?: string;
}): string => {
  if (item.artists && item.artists.length > 0) {
    const names = item.artists
      .map(artist => cleanText(artist.name))
      .filter(Boolean);
    if (names.length > 0) {
      return names.join(', ');
    }
  }

  return cleanText(item.subtitle);
};

const isHttpUrl = (value?: string): value is string => {
  if (!value) {
    return false;
  }

  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
};

export const formatSpotifySearchQuery = (track: SpotifyTrack): string => {
  const artist = cleanText(track.artist);
  const name = cleanText(track.name);

  return artist ? `${artist} - ${name}` : name;
};

const buildParsedSpotifyUrl = (type: SpotifyResourceType, id: string): ParsedSpotifyUrl => ({
  type,
  id,
  canonicalUrl: `https://open.spotify.com/${type}/${id}`,
  embedUrl: `https://open.spotify.com/embed/${type}/${id}`,
});

const parseSpotifyUri = (trimmed: string): ParsedSpotifyUrl | null => {
  const parts = trimmed.split(':').filter(Boolean);
  // Support spotify:<type>:<id> and spotify:user:<user>:playlist:<id>.
  if (parts.length >= 3 && isSpotifyResourceType(parts[1]) && parts[2]) {
    return buildParsedSpotifyUrl(parts[1], parts[2]);
  }

  if (parts.length >= 5 && parts[1] === 'user' && parts[3] === 'playlist' && parts[4]) {
    return buildParsedSpotifyUrl('playlist', parts[4]);
  }

  return null;
};

export const parseSpotifyUrl = (input: string): ParsedSpotifyUrl | null => {
  const trimmed = input.trim();

  if (trimmed.startsWith('spotify:')) {
    return parseSpotifyUri(trimmed);
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  if (url.host !== 'open.spotify.com') {
    return null;
  }

  const segments = url.pathname.split('/').filter(Boolean);
  let index = 0;

  // Strip optional locale prefix (e.g., /intl-en/) and /embed/ prefix.
  if (segments[index]?.startsWith('intl-')) {
    index++;
  }

  if (segments[index] === 'embed') {
    index++;
  }

  // Strip legacy /user/<username>/ prefix for playlists.
  if (segments[index] === 'user' && segments[index + 2] === 'playlist') {
    index += 2;
  }

  const type = segments[index];
  const id = segments[index + 1];

  if (!type || !id || !isSpotifyResourceType(type)) {
    return null;
  }

  return buildParsedSpotifyUrl(type, id);
};

export const resolveOdesliTrack = async (canonicalUrl: string): Promise<OdesliResolution> => {
  const apiKey = process.env.ODESLI_API_KEY?.trim();
  const searchParams = apiKey
    ? {url: canonicalUrl, key: apiKey}
    : {url: canonicalUrl};

  const response = await got(ODESLI_API_URL, {
    searchParams,
    timeout: {request: REQUEST_TIMEOUT_MS},
    retry: {limit: 0},
  }).json<OdesliResponse>();

  const youtubeMusicLink = response.linksByPlatform?.youtubeMusic;
  const rawYoutubeMusicUrl = youtubeMusicLink?.url;
  const youtubeMusicUrl = isHttpUrl(rawYoutubeMusicUrl) ? rawYoutubeMusicUrl : null;

  const entityId = response.linksByPlatform?.spotify?.entityUniqueId
    ?? response.entityUniqueId
    ?? youtubeMusicLink?.entityUniqueId;
  const entity = entityId ? response.entitiesByUniqueId?.[entityId] : undefined;
  const rawThumbnailUrl = entity?.thumbnailUrl;

  return {
    youtubeMusicUrl,
    title: cleanText(entity?.title) || undefined,
    artist: cleanText(entity?.artistName) || undefined,
    thumbnailUrl: isHttpUrl(rawThumbnailUrl) ? rawThumbnailUrl : undefined,
  };
};

const extractEmbedEntity = (html: string): EmbedEntity => {
  const match = NEXT_DATA_SCRIPT_REGEX.exec(html);
  const jsonText = match ? match[1] : undefined;
  if (!jsonText) {
    throw new Error('Could not find __NEXT_DATA__ in Spotify embed response.');
  }

  let nextData: SpotifyEmbedNextData;
  try {
    nextData = JSON.parse(jsonText) as SpotifyEmbedNextData;
  } catch {
    throw new Error('Could not parse __NEXT_DATA__ JSON from Spotify embed response.');
  }

  const entity = nextData.props?.pageProps?.state?.data?.entity;
  if (!entity) {
    throw new Error('Spotify embed response did not contain entity metadata.');
  }

  return entity;
};

const parseEmbedCollectionTracks = (
  entity: EmbedEntity,
  parsedUrl: ParsedSpotifyUrl,
): SpotifyEmbedResult => {
  const trackList = entity.trackList ?? [];
  const collectionTitle = cleanText(entity.name ?? entity.title);
  const fallbackArtist = parsedUrl.type === 'artist'
    ? collectionTitle
    : extractArtistText(entity);

  const tracks: SpotifyTrack[] = [];
  for (const item of trackList) {
    const name = cleanText(item.title ?? item.name);
    if (!name) {
      continue;
    }

    const artist = extractArtistText(item) || fallbackArtist;
    const durationMs = parsePositiveDurationMs(item.duration);
    tracks.push(durationMs === undefined ? {name, artist} : {name, artist, durationMs});
  }

  if (tracks.length === 0) {
    throw new Error('Spotify embed response did not contain any tracks.');
  }

  const playlist: QueuedPlaylist | undefined = parsedUrl.type === 'artist'
    ? undefined
    : {
      title: collectionTitle || `Spotify ${parsedUrl.type}`,
      source: parsedUrl.canonicalUrl,
    };

  return {tracks, playlist};
};

export const parseSpotifyEmbedNextData = (
  html: string,
  parsedUrl: ParsedSpotifyUrl,
): SpotifyEmbedResult => {
  const entity = extractEmbedEntity(html);

  if (parsedUrl.type === 'track') {
    const name = cleanText(entity.name ?? entity.title);
    const artist = extractArtistText(entity);
    const durationMs = parsePositiveDurationMs(entity.duration);

    if (!name) {
      throw new Error('Spotify embed response did not contain a track title.');
    }

    return {
      tracks: [durationMs === undefined ? {name, artist} : {name, artist, durationMs}],
    };
  }

  return parseEmbedCollectionTracks(entity, parsedUrl);
};

export const fetchSpotifyEmbed = async (parsedUrl: ParsedSpotifyUrl): Promise<SpotifyEmbedResult> => {
  const html = await got(parsedUrl.embedUrl, {
    timeout: {request: REQUEST_TIMEOUT_MS},
    retry: {limit: 0},
    headers: {
      'user-agent': 'Mozilla/5.0 (compatible; MuseBot/1.0)',
    },
  }).text();

  return parseSpotifyEmbedNextData(html, parsedUrl);
};

const getFlexColumnRuns = (item: YtMusicListItemRenderer, index: number): string[] => {
  const runs = item.flexColumns?.[index]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs ?? [];
  return runs.map(run => run.text ?? '').filter(Boolean);
};

const parseYouTubeMusicItem = (item?: YtMusicListItemRenderer): YouTubeMusicCandidate | null => {
  if (!item) {
    return null;
  }

  const videoId = item.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId
    ?? item.playlistItemData?.videoId;
  if (!videoId || !YOUTUBE_VIDEO_ID_REGEX.test(videoId)) {
    return null;
  }

  const title = cleanText(getFlexColumnRuns(item, 0).join(''));
  if (!title) {
    return null;
  }

  const subtitleParts = getFlexColumnRuns(item, 1)
    .join('')
    .split('•')
    .map(part => cleanText(part))
    .filter(Boolean);

  const lastPart = subtitleParts.at(-1);
  const lengthSeconds = lastPart && DURATION_TEXT_REGEX.test(lastPart) ? parseTime(lastPart) : 0;
  const artist = subtitleParts[0] && !DURATION_TEXT_REGEX.test(subtitleParts[0]) ? subtitleParts[0] : '';

  const thumbnails = item.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails ?? [];
  const rawThumbnailUrl = thumbnails.at(-1)?.url;
  const thumbnailUrl = isHttpUrl(rawThumbnailUrl) ? rawThumbnailUrl : null;

  return {
    videoId,
    title,
    artist,
    lengthSeconds,
    thumbnailUrl,
  };
};

export const parseYouTubeMusicSearchResponse = (response: YtMusicSearchResponse): YouTubeMusicCandidate[] => {
  const tabs = response.contents?.tabbedSearchResultsRenderer?.tabs ?? [];
  const sections = tabs[0]?.tabRenderer?.content?.sectionListRenderer?.contents ?? [];
  const shelf = sections.find(section => section.musicShelfRenderer)?.musicShelfRenderer;
  const items = shelf?.contents ?? [];

  const candidates: YouTubeMusicCandidate[] = [];
  for (const entry of items) {
    const candidate = parseYouTubeMusicItem(entry.musicResponsiveListItemRenderer);
    if (candidate) {
      candidates.push(candidate);
    }
  }

  return candidates;
};

export const pickBestYouTubeMusicCandidate = (
  candidates: readonly YouTubeMusicCandidate[],
  targetDurationMs?: number,
): YouTubeMusicCandidate | null => {
  if (candidates.length === 0) {
    return null;
  }

  const targetSeconds = parsePositiveDurationMs(targetDurationMs);
  if (targetSeconds === undefined) {
    return candidates[0];
  }

  const desiredSeconds = targetSeconds / 1000;
  const topCandidates = candidates.slice(0, YTMUSIC_TOP_CANDIDATES_LIMIT);
  let bestCandidate: YouTubeMusicCandidate | null = null;
  let bestDiff = Number.POSITIVE_INFINITY;

  for (const candidate of topCandidates) {
    if (candidate.lengthSeconds <= 0) {
      continue;
    }

    const diff = Math.abs(candidate.lengthSeconds - desiredSeconds);
    if (diff <= YTMUSIC_DURATION_MATCH_TOLERANCE_SECONDS && diff < bestDiff) {
      bestCandidate = candidate;
      bestDiff = diff;
    }
  }

  return bestCandidate ?? candidates[0];
};

export const searchYouTubeMusicSong = async (
  query: string,
  targetDurationMs?: number,
): Promise<SongMetadata | null> => {
  const trimmedQuery = cleanText(query);
  if (!trimmedQuery) {
    return null;
  }

  const response = await got.post(YTMUSIC_SEARCH_URL, {
    json: {
      context: {
        client: {
          clientName: 'WEB_REMIX',
          clientVersion: '1.20240101.01.00',
        },
      },
      query: trimmedQuery,
      params: YTMUSIC_SONGS_FILTER_PARAMS,
    },
    headers: {
      'user-agent': 'Mozilla/5.0 (compatible; MuseBot/1.0)',
    },
    timeout: {request: REQUEST_TIMEOUT_MS},
    retry: {limit: 0},
  }).json<YtMusicSearchResponse>();

  const candidates = parseYouTubeMusicSearchResponse(response);
  const best = pickBestYouTubeMusicCandidate(candidates, targetDurationMs);
  if (!best) {
    return null;
  }

  return {
    source: MediaSource.Youtube,
    url: best.videoId,
    title: best.title,
    artist: best.artist || 'YouTube Music',
    length: best.lengthSeconds,
    offset: 0,
    playlist: null,
    isLive: false,
    thumbnailUrl: best.thumbnailUrl,
  };
};
