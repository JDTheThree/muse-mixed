import 'reflect-metadata';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
  spotifyFindUnique: vi.fn(),
  spotifyUpsert: vi.fn(),
  spotifyDeleteMany: vi.fn(),
  keywordFindUnique: vi.fn(),
  keywordUpsert: vi.fn(),
  keywordDeleteMany: vi.fn(),
  hasOdesliApiKey: vi.fn(),
  resolveOdesliTrack: vi.fn(),
  fetchSpotifyEmbed: vi.fn(),
  searchYouTubeMusicSong: vi.fn(),
  getYouTubeMetadata: vi.fn(),
  getSoundCloudMetadata: vi.fn(),
}));

vi.mock('../src/services/player.js', () => ({
  MediaSource: {Youtube: 0, HLS: 1, SoundCloud: 2},
}));

vi.mock('../src/utils/db.js', () => ({
  prisma: {
    spotifyLinkCache: {
      findUnique: mocks.spotifyFindUnique,
      upsert: mocks.spotifyUpsert,
      deleteMany: mocks.spotifyDeleteMany,
    },
    keywordLinkCache: {
      findUnique: mocks.keywordFindUnique,
      upsert: mocks.keywordUpsert,
      deleteMany: mocks.keywordDeleteMany,
    },
  },
}));

vi.mock('../src/utils/spotify-links.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/utils/spotify-links.js')>(),
  hasOdesliApiKey: mocks.hasOdesliApiKey,
  resolveOdesliTrack: mocks.resolveOdesliTrack,
  fetchSpotifyEmbed: mocks.fetchSpotifyEmbed,
  searchYouTubeMusicSong: mocks.searchYouTubeMusicSong,
}));

vi.mock('../src/utils/yt-dlp.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/utils/yt-dlp.js')>(),
  getYouTubeMetadata: mocks.getYouTubeMetadata,
  getSoundCloudMetadata: mocks.getSoundCloudMetadata,
}));

import TrackResolutionCache, {normalizeKeywordCacheKey} from '../src/services/track-resolution-cache.js';
import GetSongs from '../src/services/get-songs.js';
import {MediaSource, type SongMetadata} from '../src/services/player-types.js';

const makeSong = (overrides: Partial<SongMetadata> = {}): SongMetadata => ({
  source: MediaSource.Youtube,
  url: 'dQw4w9WgXcQ',
  title: 'Never Gonna Give You Up',
  artist: 'Rick Astley',
  length: 213,
  offset: 0,
  playlist: null,
  isLive: false,
  thumbnailUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg',
  ...overrides,
});

const makeInMemoryCache = () => {
  const spotifyRows = new Map<string, {
    spotifyUrl: string;
    youtubeUrl: string;
    title: string;
    artist: string;
    length: number;
    thumbnailUrl: string | null;
    isLive: boolean;
  }>();
  const keywordRows = new Map<string, {
    keyword: string;
    youtubeUrl: string;
    title: string;
    artist: string;
    length: number;
    thumbnailUrl: string | null;
    isLive: boolean;
  }>();

  mocks.spotifyFindUnique.mockImplementation(async ({where: {spotifyUrl}}: {where: {spotifyUrl: string}}) => (
    spotifyRows.get(spotifyUrl) ?? null
  ));
  mocks.spotifyUpsert.mockImplementation(async ({where: {spotifyUrl}, create}: {where: {spotifyUrl: string}; create: typeof spotifyRows extends Map<string, infer V> ? V : never}) => {
    spotifyRows.set(spotifyUrl, create);
    return create;
  });
  mocks.spotifyDeleteMany.mockImplementation(async ({where: {youtubeUrl: {in: ids}}}: {where: {youtubeUrl: {in: string[]}}}) => {
    let count = 0;
    for (const [key, row] of spotifyRows.entries()) {
      if (ids.includes(row.youtubeUrl)) {
        spotifyRows.delete(key);
        count++;
      }
    }

    return {count};
  });

  mocks.keywordFindUnique.mockImplementation(async ({where: {keyword}}: {where: {keyword: string}}) => (
    keywordRows.get(keyword) ?? null
  ));
  mocks.keywordUpsert.mockImplementation(async ({where: {keyword}, create}: {where: {keyword: string}; create: typeof keywordRows extends Map<string, infer V> ? V : never}) => {
    keywordRows.set(keyword, create);
    return create;
  });
  mocks.keywordDeleteMany.mockImplementation(async ({where: {youtubeUrl: {in: ids}}}: {where: {youtubeUrl: {in: string[]}}}) => {
    let count = 0;
    for (const [key, row] of keywordRows.entries()) {
      if (ids.includes(row.youtubeUrl)) {
        keywordRows.delete(key);
        count++;
      }
    }

    return {count};
  });

  return {cache: new TrackResolutionCache(), spotifyRows, keywordRows};
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.hasOdesliApiKey.mockReturnValue(false);
  mocks.resolveOdesliTrack.mockResolvedValue({youtubeMusicUrl: null});
  mocks.fetchSpotifyEmbed.mockRejectedValue(new Error('embed unavailable'));
  mocks.searchYouTubeMusicSong.mockResolvedValue(null);
  mocks.getYouTubeMetadata.mockRejectedValue(new Error('yt-dlp unavailable'));
});

describe('TrackResolutionCache', () => {
  it('normalizes keyword cache keys across case and whitespace', () => {
    expect(normalizeKeywordCacheKey('  Lofi   Hip   Hop  ')).toBe('lofi hip hop');
    expect(normalizeKeywordCacheKey('RICK ASTLEY - Never Gonna Give You Up')).toBe('rick astley - never gonna give you up');
  });

  it('stores and retrieves Spotify and keyword tracks while ignoring live streams and non-YouTube tracks', async () => {
    const {cache, spotifyRows, keywordRows} = makeInMemoryCache();
    const song = makeSong();

    await cache.setSpotifyTrack('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT', song);
    await cache.setKeywordTrack('  Rick Astley  ', song);

    await expect(cache.getSpotifyTrack('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT')).resolves.toEqual(song);
    await expect(cache.getKeywordTrack('rick astley')).resolves.toEqual(song);

    // Live streams and non-YouTube sources must not be cached.
    await cache.setKeywordTrack('live radio', makeSong({isLive: true}));
    await cache.setKeywordTrack('sc track', makeSong({source: MediaSource.SoundCloud}));
    expect(keywordRows.size).toBe(1);
    expect(spotifyRows.size).toBe(1);
  });

  it('evicts matching entries from both caches by video ID or full YouTube URL', async () => {
    const {cache, spotifyRows, keywordRows} = makeInMemoryCache();
    const song = makeSong({url: 'dQw4w9WgXcQ'});
    const otherSong = makeSong({url: 'abcdefghijk', title: 'Other'});

    await cache.setSpotifyTrack('https://open.spotify.com/track/1', song);
    await cache.setKeywordTrack('rick astley', song);
    await cache.setKeywordTrack('other song', otherSong);

    await cache.evictByYouTubeUrl('https://music.youtube.com/watch?v=dQw4w9WgXcQ');

    expect(spotifyRows.size).toBe(0);
    expect(keywordRows.has('rick astley')).toBe(false);
    expect(keywordRows.has('other song')).toBe(true);
  });

  it('degrades gracefully to cache misses when Prisma throws', async () => {
    mocks.spotifyFindUnique.mockRejectedValueOnce(new Error('db locked'));
    mocks.keywordFindUnique.mockRejectedValueOnce(new Error('db locked'));
    const cache = new TrackResolutionCache();

    await expect(cache.getSpotifyTrack('https://open.spotify.com/track/1')).resolves.toBeNull();
    await expect(cache.getKeywordTrack('lofi')).resolves.toBeNull();
  });
});

describe('GetSongs local cache integration', () => {
  it('serves repeated Spotify track requests from SpotifyLinkCache without calling embed, YouTube Music, or YouTube', async () => {
    const {cache} = makeInMemoryCache();
    const song = makeSong();
    const youtubeAPI = {
      search: vi.fn().mockResolvedValue([]),
      getVideo: vi.fn().mockResolvedValue([]),
      getPlaylist: vi.fn().mockResolvedValue([]),
    };
    const getSongs = new GetSongs(youtubeAPI as never, undefined, undefined, cache);
    mocks.fetchSpotifyEmbed.mockResolvedValue({
      tracks: [{artist: 'Rick Astley', name: 'Never Gonna Give You Up', durationMs: 213_560}],
    });
    mocks.searchYouTubeMusicSong.mockResolvedValue(song);

    // First call populates SpotifyLinkCache.
    await expect(getSongs.getSongs('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=abc', 20, false))
      .resolves.toEqual([[song], '']);
    expect(mocks.fetchSpotifyEmbed).toHaveBeenCalledOnce();
    expect(mocks.searchYouTubeMusicSong).toHaveBeenCalledOnce();

    // Second call (even via localized URL or spotify URI) hits SpotifyLinkCache with zero external calls.
    await expect(getSongs.getSongs('https://open.spotify.com/intl-en/track/4cOdK2wGLETKBW3PvgPWqT', 20, false))
      .resolves.toEqual([[song], '']);
    await expect(getSongs.getSongs('spotify:track:4cOdK2wGLETKBW3PvgPWqT', 20, false))
      .resolves.toEqual([[song], '']);

    expect(mocks.fetchSpotifyEmbed).toHaveBeenCalledOnce();
    expect(mocks.searchYouTubeMusicSong).toHaveBeenCalledOnce();
    expect(youtubeAPI.getVideo).not.toHaveBeenCalled();
    expect(youtubeAPI.search).not.toHaveBeenCalled();
  });

  it('serves repeated keyword searches and Spotify playlist tracks from KeywordLinkCache without calling YouTube search', async () => {
    const {cache} = makeInMemoryCache();
    const lofiSong = makeSong({url: 'lofiVideo11', title: 'Lofi Study'});
    const daftSong = makeSong({url: 'daftVideo11', title: 'Get Lucky', artist: 'Daft Punk'});
    const youtubeAPI = {
      search: vi.fn()
        .mockResolvedValueOnce([lofiSong])
        .mockResolvedValueOnce([daftSong]),
      getVideo: vi.fn().mockResolvedValue([]),
      getPlaylist: vi.fn().mockResolvedValue([]),
    };
    const getSongs = new GetSongs(youtubeAPI as never, undefined, undefined, cache);

    // Keyword search miss -> populates cache.
    await expect(getSongs.getSongs('Lofi Study', 20, false)).resolves.toEqual([[lofiSong], '']);
    // Normalized keyword hit -> zero extra YouTube searches.
    await expect(getSongs.getSongs('  lofi   study ', 20, false)).resolves.toEqual([[lofiSong], '']);
    expect(youtubeAPI.search).toHaveBeenCalledTimes(1);

    // Spotify playlist populates KeywordLinkCache for "Artist - Track Title" and reuses it on repeat.
    const playlistUrl = 'https://open.spotify.com/playlist/pl-1';
    mocks.fetchSpotifyEmbed.mockResolvedValue({
      tracks: [{artist: 'Daft Punk', name: 'Get Lucky'}],
      playlist: {title: 'Dance', source: playlistUrl},
    });
    await getSongs.getSongs(playlistUrl, 20, false);
    await getSongs.getSongs(playlistUrl, 20, false);

    expect(youtubeAPI.search).toHaveBeenCalledTimes(2);
    expect(youtubeAPI.search).toHaveBeenNthCalledWith(2, 'Daft Punk - Get Lucky', false);
  });

  it('evicts stale cached videos and falls back to fresh search when chapter lookup finds the video unavailable', async () => {
    const {cache, keywordRows} = makeInMemoryCache();
    const stale = makeSong({url: 'deadVideo11', title: 'Old Upload'});
    const fresh = makeSong({url: 'liveVideo11', title: 'Fresh Upload'});
    await cache.setKeywordTrack('my mix', stale);

    const youtubeAPI = {
      search: vi.fn().mockResolvedValue([fresh]),
      getVideo: vi.fn().mockRejectedValue(new Error('Video could not be found.')),
      getPlaylist: vi.fn().mockResolvedValue([]),
    };
    const getSongs = new GetSongs(youtubeAPI as never, undefined, undefined, cache);

    await expect(getSongs.getSongs('my mix', 20, true)).resolves.toEqual([[fresh], '']);
    expect(youtubeAPI.getVideo).toHaveBeenCalledWith('deadVideo11', true);
    expect(keywordRows.has('my mix')).toBe(false);
    expect(youtubeAPI.search).toHaveBeenCalledWith('my mix', true);
  });
});
