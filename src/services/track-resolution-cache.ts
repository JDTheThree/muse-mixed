import {injectable} from 'inversify';
import getYouTubeID from 'get-youtube-id';
import {prisma} from '../utils/db.js';
import debug from '../utils/debug.js';
import {MediaSource, type SongMetadata} from './player-types.js';

interface CachedTrackRow {
  readonly youtubeUrl: string;
  readonly title: string;
  readonly artist: string;
  readonly length: number;
  readonly thumbnailUrl: string | null;
  readonly isLive: boolean;
}

export const normalizeKeywordCacheKey = (query: string): string =>
  query.trim().replace(/\s+/g, ' ').toLowerCase();

const isCacheableYouTubeTrack = (song: SongMetadata): boolean =>
  song.source === MediaSource.Youtube && !song.isLive && song.url.trim().length > 0;

const toSongMetadata = (row: CachedTrackRow): SongMetadata => ({
  source: MediaSource.Youtube,
  url: row.youtubeUrl,
  title: row.title,
  artist: row.artist,
  length: row.length,
  offset: 0,
  playlist: null,
  isLive: row.isLive,
  thumbnailUrl: row.thumbnailUrl,
});

const getYouTubeUrlCandidates = (youtubeUrl: string): string[] => {
  const trimmed = youtubeUrl.trim();
  if (!trimmed) {
    return [];
  }

  const candidates = new Set<string>([trimmed]);
  const extractedId = trimmed.length === 11 ? trimmed : getYouTubeID(trimmed);
  if (extractedId) {
    candidates.add(extractedId);
  }

  return [...candidates];
};

@injectable()
export default class TrackResolutionCache {
  async getSpotifyTrack(canonicalSpotifyUrl: string): Promise<SongMetadata | null> {
    const spotifyUrl = canonicalSpotifyUrl.trim();
    if (!spotifyUrl) {
      return null;
    }

    try {
      const entry = await prisma.spotifyLinkCache.findUnique({
        where: {spotifyUrl},
      });
      if (!entry || entry.isLive) {
        return null;
      }

      debug('SpotifyLinkCache hit: %s -> %s', spotifyUrl, entry.youtubeUrl);
      return toSongMetadata(entry);
    } catch (error: unknown) {
      debug('SpotifyLinkCache lookup failed for %s: %O', spotifyUrl, error);
      return null;
    }
  }

  async setSpotifyTrack(canonicalSpotifyUrl: string, song: SongMetadata): Promise<void> {
    const spotifyUrl = canonicalSpotifyUrl.trim();
    if (!spotifyUrl || !isCacheableYouTubeTrack(song)) {
      return;
    }

    const payload = {
      youtubeUrl: song.url,
      title: song.title,
      artist: song.artist,
      length: song.length,
      thumbnailUrl: song.thumbnailUrl,
      isLive: false,
    };

    try {
      await prisma.spotifyLinkCache.upsert({
        where: {spotifyUrl},
        update: payload,
        create: {
          spotifyUrl,
          ...payload,
        },
      });
    } catch (error: unknown) {
      debug('SpotifyLinkCache write failed for %s: %O', spotifyUrl, error);
    }
  }

  async getKeywordTrack(query: string): Promise<SongMetadata | null> {
    const keyword = normalizeKeywordCacheKey(query);
    if (!keyword) {
      return null;
    }

    try {
      const entry = await prisma.keywordLinkCache.findUnique({
        where: {keyword},
      });
      if (!entry || entry.isLive) {
        return null;
      }

      debug('KeywordLinkCache hit: %s -> %s', keyword, entry.youtubeUrl);
      return toSongMetadata(entry);
    } catch (error: unknown) {
      debug('KeywordLinkCache lookup failed for %s: %O', keyword, error);
      return null;
    }
  }

  async setKeywordTrack(query: string, song: SongMetadata): Promise<void> {
    const keyword = normalizeKeywordCacheKey(query);
    if (!keyword || !isCacheableYouTubeTrack(song)) {
      return;
    }

    const payload = {
      youtubeUrl: song.url,
      title: song.title,
      artist: song.artist,
      length: song.length,
      thumbnailUrl: song.thumbnailUrl,
      isLive: false,
    };

    try {
      await prisma.keywordLinkCache.upsert({
        where: {keyword},
        update: payload,
        create: {
          keyword,
          ...payload,
        },
      });
    } catch (error: unknown) {
      debug('KeywordLinkCache write failed for %s: %O', keyword, error);
    }
  }

  async evictByYouTubeUrl(youtubeUrl: string): Promise<void> {
    const candidates = getYouTubeUrlCandidates(youtubeUrl);
    if (candidates.length === 0) {
      return;
    }

    try {
      await Promise.all([
        prisma.spotifyLinkCache.deleteMany({
          where: {
            youtubeUrl: {in: candidates},
          },
        }),
        prisma.keywordLinkCache.deleteMany({
          where: {
            youtubeUrl: {in: candidates},
          },
        }),
      ]);
      debug('Evicted cached links for unavailable YouTube URL: %s', youtubeUrl);
    } catch (error: unknown) {
      debug('Failed to evict cached links for %s: %O', youtubeUrl, error);
    }
  }
}
