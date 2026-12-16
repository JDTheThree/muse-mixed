import 'reflect-metadata';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const dependencyMocks = vi.hoisted(() => ({
  ffprobe: vi.fn(),
  shuffle: vi.fn((tracks: unknown[]) => tracks),
  getSoundCloudMetadata: vi.fn(),
  getYouTubeMetadata: vi.fn(),
  hasOdesliApiKey: vi.fn(),
  resolveOdesliTrack: vi.fn(),
  fetchSpotifyEmbed: vi.fn(),
  searchYouTubeMusicSong: vi.fn(),
}));

vi.mock('fluent-ffmpeg', () => ({
  default: vi.fn((url: string) => ({
    ffprobe: (options: string[], callback: (error: Error | null, data?: unknown) => void) => dependencyMocks.ffprobe(url, options, callback),
  })),
}));

vi.mock('array-shuffle', () => ({
  default: dependencyMocks.shuffle,
}));

vi.mock('../src/services/player.js', () => ({
  MediaSource: {Youtube: 0, HLS: 1, SoundCloud: 2},
}));

vi.mock('../src/utils/yt-dlp.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/utils/yt-dlp.js')>(),
  getSoundCloudMetadata: dependencyMocks.getSoundCloudMetadata,
  getYouTubeMetadata: dependencyMocks.getYouTubeMetadata,
}));

vi.mock('../src/utils/spotify-links.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/utils/spotify-links.js')>(),
  hasOdesliApiKey: dependencyMocks.hasOdesliApiKey,
  resolveOdesliTrack: dependencyMocks.resolveOdesliTrack,
  fetchSpotifyEmbed: dependencyMocks.fetchSpotifyEmbed,
  searchYouTubeMusicSong: dependencyMocks.searchYouTubeMusicSong,
}));

import GetSongs from '../src/services/get-songs.js';
import SpotifyAPI from '../src/services/spotify-api.js';
import {YtDlpMediaUnavailableError} from '../src/utils/yt-dlp.js';

const makeSong = (title: string, url = title.toLowerCase().replaceAll(' ', '-')) => ({
  title,
  artist: 'Artist',
  url,
  length: 180,
  offset: 0,
  playlist: null,
  isLive: false,
  thumbnailUrl: null,
  source: 0,
});

const makeGetSongsHarness = () => {
  const youtubeAPI = {
    search: vi.fn().mockResolvedValue([]),
    getVideo: vi.fn().mockResolvedValue([]),
    getPlaylist: vi.fn().mockResolvedValue([]),
  };
  const spotifyAPI = {
    getAlbum: vi.fn(),
    getPlaylist: vi.fn(),
    getTrack: vi.fn(),
    getArtist: vi.fn(),
  };

  return {
    getSongs: new GetSongs(youtubeAPI as never, spotifyAPI as never),
    spotifyAPI,
    youtubeAPI,
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  dependencyMocks.ffprobe.mockImplementation((_url, _options, callback) => callback(null, {}));
  dependencyMocks.shuffle.mockImplementation((tracks: unknown[]) => tracks);
  dependencyMocks.hasOdesliApiKey.mockReturnValue(false);
  dependencyMocks.resolveOdesliTrack.mockResolvedValue({youtubeMusicUrl: null});
  dependencyMocks.fetchSpotifyEmbed.mockRejectedValue(new Error('embed unavailable'));
  dependencyMocks.searchYouTubeMusicSong.mockResolvedValue(null);
  dependencyMocks.getYouTubeMetadata.mockRejectedValue(new Error('yt-dlp unavailable'));
});

describe('GetSongs provider routing', () => {
  it.each([
    'https://soundcloud.com/artist/track',
    'https://www.soundcloud.com/artist/track',
    'https://m.soundcloud.com/artist/track',
    'https://on.soundcloud.com/share-id',
    'https://snd.sc/share-id',
  ])('extracts SoundCloud metadata for %s without probing its HTML as audio', async url => {
    const {getSongs, youtubeAPI} = makeGetSongsHarness();
    dependencyMocks.getSoundCloudMetadata.mockResolvedValue({
      title: 'SoundCloud track', uploader: 'Uploader', duration: 181.7,
      webpage_url: 'https://soundcloud.com/artist/track',
      url: 'https://media.example/expired-signed-audio', thumbnail: 'https://images.example/art.jpg',
    });

    await expect(getSongs.getSongs(url, 20, false)).resolves.toEqual([[{
      title: 'SoundCloud track', artist: 'Uploader', length: 181.7, offset: 0,
      url, source: 2, isLive: false,
      playlist: null, thumbnailUrl: 'https://images.example/art.jpg',
    }], '']);
    expect(dependencyMocks.getSoundCloudMetadata).toHaveBeenCalledWith(url, 20);
    expect(dependencyMocks.ffprobe).not.toHaveBeenCalled();
    expect(youtubeAPI.search).not.toHaveBeenCalled();
  });

  it('caps SoundCloud playlists in source order and retains page URLs', async () => {
    const {getSongs} = makeGetSongsHarness();
    const url = 'https://soundcloud.com/artist/sets/album';
    dependencyMocks.getSoundCloudMetadata
      .mockResolvedValueOnce({title: 'Album', entries: [
        {url: 'https://soundcloud.com/artist/first'},
        {url: 'https://soundcloud.com/artist/second'},
      ]})
      .mockResolvedValueOnce({title: 'First', duration: 100});
    const [songs] = await getSongs.getSongs(url, 1, false);
    expect(songs).toEqual([expect.objectContaining({
      title: 'First', url: 'https://soundcloud.com/artist/first',
      source: 2, length: 100, playlist: {title: 'Album', source: url},
    })]);
    expect(dependencyMocks.getSoundCloudMetadata).toHaveBeenCalledWith(url, 1);
    expect(dependencyMocks.getSoundCloudMetadata).toHaveBeenCalledWith('https://soundcloud.com/artist/first', 1);
    expect(dependencyMocks.getSoundCloudMetadata).toHaveBeenCalledTimes(2);
  });

  it('propagates SoundCloud failures without falling back to ffprobe or a YouTube search', async () => {
    const {getSongs, youtubeAPI} = makeGetSongsHarness();
    dependencyMocks.getSoundCloudMetadata.mockRejectedValue(new Error('SoundCloud unavailable'));
    await expect(getSongs.getSongs('https://soundcloud.com/artist/removed', 20, false))
      .rejects.toThrow('SoundCloud unavailable');
    expect(dependencyMocks.ffprobe).not.toHaveBeenCalled();
    expect(youtubeAPI.search).not.toHaveBeenCalled();
  });

  it.each([
    'This video is DRM protected',
    'ERROR: [soundcloud] artist/removed: Unable to download JSON metadata: HTTP Error 404: Not Found',
  ])('retains playable SoundCloud playlist entries when another is unavailable: %s', async detail => {
    const {getSongs} = makeGetSongsHarness();
    dependencyMocks.getSoundCloudMetadata
      .mockResolvedValueOnce({title: 'Album', entries: [
        {url: 'https://soundcloud.com/artist/first'},
        {url: 'https://soundcloud.com/artist/protected'},
        {url: 'https://soundcloud.com/artist/last'},
      ]})
      .mockResolvedValueOnce({title: 'First', duration: 100})
      .mockRejectedValueOnce(new YtDlpMediaUnavailableError(detail))
      .mockResolvedValueOnce({title: 'Last', duration: 200});
    const [songs] = await getSongs.getSongs('https://soundcloud.com/artist/sets/album', 3, false);
    expect(songs.map(song => song.title)).toEqual(['First', 'Last']);
  });

  it('uses YouTube search for a free-text query without touching YouTube Music', async () => {
    const {getSongs, youtubeAPI} = makeGetSongsHarness();
    const result = [makeSong('Search result')];
    youtubeAPI.search.mockResolvedValue(result);

    await expect(getSongs.getSongs('lofi beats', 20, true)).resolves.toEqual([result, '']);
    expect(youtubeAPI.search).toHaveBeenCalledWith('lofi beats', true);
    expect(youtubeAPI.getVideo).not.toHaveBeenCalled();
    expect(youtubeAPI.getPlaylist).not.toHaveBeenCalled();
    expect(dependencyMocks.searchYouTubeMusicSong).not.toHaveBeenCalled();
  });

  it.each([
    'Queen:Bohemian Rhapsody',
    'C418: Sweden',
  ])('uses YouTube search for colon-bearing free text %s', async query => {
    const {getSongs, spotifyAPI, youtubeAPI} = makeGetSongsHarness();
    const result = [makeSong('Search result')];
    youtubeAPI.search.mockResolvedValue(result);

    await expect(getSongs.getSongs(query, 20, true)).resolves.toEqual([result, '']);
    expect(youtubeAPI.search).toHaveBeenCalledWith(query, true);
    expect(youtubeAPI.getVideo).not.toHaveBeenCalled();
    expect(youtubeAPI.getPlaylist).not.toHaveBeenCalled();
    expect(spotifyAPI.getTrack).not.toHaveBeenCalled();
    expect(dependencyMocks.ffprobe).not.toHaveBeenCalled();
  });

  it('routes a YouTube URL directly to the video provider', async () => {
    const {getSongs, youtubeAPI} = makeGetSongsHarness();
    const result = [makeSong('YouTube result', 'abcdefghijk')];
    const url = 'https://www.youtube.com/watch?v=abcdefghijk';
    youtubeAPI.getVideo.mockResolvedValue(result);

    await expect(getSongs.getSongs(url, 20, false)).resolves.toEqual([result, '']);
    expect(youtubeAPI.getVideo).toHaveBeenCalledWith(url, false);
    expect(youtubeAPI.search).not.toHaveBeenCalled();
  });

  it('routes open.spotify.com/track URLs through Spotify embed + YouTube Music song matching when no Odesli key is set', async () => {
    const youtubeAPI = {
      search: vi.fn().mockResolvedValue([]),
      getVideo: vi.fn().mockResolvedValue([]),
      getPlaylist: vi.fn().mockResolvedValue([]),
    };
    const getSongs = new GetSongs(youtubeAPI as never);
    const url = 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=share123';
    const ytmSong = makeSong('Never Gonna Give You Up', 'dQw4w9WgXcQ');
    dependencyMocks.fetchSpotifyEmbed.mockResolvedValue({
      tracks: [{artist: 'Rick Astley', name: 'Never Gonna Give You Up', durationMs: 213_560}],
    });
    dependencyMocks.searchYouTubeMusicSong.mockResolvedValue(ytmSong);

    await expect(getSongs.getSongs(url, 20, false)).resolves.toEqual([[ytmSong], '']);
    expect(dependencyMocks.resolveOdesliTrack).not.toHaveBeenCalled();
    expect(dependencyMocks.searchYouTubeMusicSong).toHaveBeenCalledWith('Rick Astley - Never Gonna Give You Up', 213_560);
    expect(youtubeAPI.search).not.toHaveBeenCalled();
  });

  it('routes open.spotify.com/track URLs through Odesli first when ODESLI_API_KEY is configured', async () => {
    dependencyMocks.hasOdesliApiKey.mockReturnValue(true);
    const youtubeAPI = {
      search: vi.fn().mockResolvedValue([]),
      getVideo: vi.fn().mockResolvedValue([makeSong('Exact YTM match', 'dQw4w9WgXcQ')]),
      getPlaylist: vi.fn().mockResolvedValue([]),
    };
    const getSongs = new GetSongs(youtubeAPI as never);
    const url = 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=share123';
    const ytmUrl = 'https://music.youtube.com/watch?v=dQw4w9WgXcQ';
    dependencyMocks.resolveOdesliTrack.mockResolvedValue({
      youtubeMusicUrl: ytmUrl,
      title: 'Never Gonna Give You Up',
      artist: 'Rick Astley',
    });

    await expect(getSongs.getSongs(url, 20, false)).resolves.toEqual([
      [makeSong('Exact YTM match', 'dQw4w9WgXcQ')],
      '',
    ]);
    expect(dependencyMocks.resolveOdesliTrack).toHaveBeenCalledWith('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT');
    expect(youtubeAPI.getVideo).toHaveBeenCalledWith(ytmUrl, false);
    expect(dependencyMocks.fetchSpotifyEmbed).not.toHaveBeenCalled();
    expect(youtubeAPI.search).not.toHaveBeenCalled();
  });

  it('passes Odesli youtubeMusic URL straight to yt-dlp metadata if YouTube API lookup fails', async () => {
    dependencyMocks.hasOdesliApiKey.mockReturnValue(true);
    const youtubeAPI = {
      search: vi.fn().mockResolvedValue([]),
      getVideo: vi.fn().mockRejectedValue(new Error('quota exceeded')),
      getPlaylist: vi.fn().mockResolvedValue([]),
    };
    const getSongs = new GetSongs(youtubeAPI as never);
    const url = 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT';
    const ytmUrl = 'https://music.youtube.com/watch?v=dQw4w9WgXcQ';
    dependencyMocks.resolveOdesliTrack.mockResolvedValue({
      youtubeMusicUrl: ytmUrl,
      title: 'Never Gonna Give You Up',
      artist: 'Rick Astley',
    });
    dependencyMocks.getYouTubeMetadata.mockResolvedValue({
      title: 'Never Gonna Give You Up',
      artist: 'Rick Astley',
      duration: 213,
      thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
    });

    await expect(getSongs.getSongs(url, 20, false)).resolves.toEqual([[{
      url: 'dQw4w9WgXcQ',
      source: 0,
      isLive: false,
      title: 'Never Gonna Give You Up',
      artist: 'Rick Astley',
      length: 213,
      offset: 0,
      playlist: null,
      thumbnailUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
    }], '']);
    expect(dependencyMocks.getYouTubeMetadata).toHaveBeenCalledWith(ytmUrl);
    expect(youtubeAPI.search).not.toHaveBeenCalled();
  });

  it('falls back to Spotify embed and searches "Artist - Track Title" when Odesli hits its rate limit', async () => {
    dependencyMocks.hasOdesliApiKey.mockReturnValue(true);
    const youtubeAPI = {
      search: vi.fn().mockResolvedValue([makeSong('Fallback track', 'fallback-id')]),
      getVideo: vi.fn().mockResolvedValue([]),
      getPlaylist: vi.fn().mockResolvedValue([]),
    };
    const getSongs = new GetSongs(youtubeAPI as never);
    const url = 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT';
    dependencyMocks.resolveOdesliTrack.mockRejectedValue(new Error('Response code 429 (Too Many Requests)'));
    dependencyMocks.fetchSpotifyEmbed.mockResolvedValue({
      tracks: [{artist: 'Rick Astley', name: 'Never Gonna Give You Up'}],
    });

    await expect(getSongs.getSongs(url, 20, false)).resolves.toEqual([
      [makeSong('Fallback track', 'fallback-id')],
      '',
    ]);
    expect(dependencyMocks.fetchSpotifyEmbed).toHaveBeenCalledWith({
      type: 'track',
      id: '4cOdK2wGLETKBW3PvgPWqT',
      canonicalUrl: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
      embedUrl: 'https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT',
    });
    expect(youtubeAPI.search).toHaveBeenCalledWith('Rick Astley - Never Gonna Give You Up', false);
  });

  it('routes Spotify playlists directly through Spotify embed and searches "Artist - Track Title"', async () => {
    const youtubeAPI = {
      search: vi.fn()
        .mockResolvedValueOnce([makeSong('First song', 'yt-1')])
        .mockResolvedValueOnce([makeSong('Second song', 'yt-2')]),
      getVideo: vi.fn().mockResolvedValue([]),
      getPlaylist: vi.fn().mockResolvedValue([]),
    };
    const getSongs = new GetSongs(youtubeAPI as never);
    const url = 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M';
    dependencyMocks.fetchSpotifyEmbed.mockResolvedValue({
      tracks: [
        {artist: 'Daft Punk', name: 'Get Lucky'},
        {artist: 'Justice', name: 'D.A.N.C.E.'},
        {artist: 'Modjo', name: 'Lady'},
      ],
      playlist: {title: 'French House', source: url},
    });

    const [songs, extraMsg] = await getSongs.getSongs(url, 2, false);

    expect(dependencyMocks.resolveOdesliTrack).not.toHaveBeenCalled();
    expect(youtubeAPI.search).toHaveBeenNthCalledWith(1, 'Daft Punk - Get Lucky', false);
    expect(youtubeAPI.search).toHaveBeenNthCalledWith(2, 'Justice - D.A.N.C.E.', false);
    expect(songs).toEqual([
      {...makeSong('First song', 'yt-1'), playlist: {title: 'French House', source: url}},
      {...makeSong('Second song', 'yt-2'), playlist: {title: 'French House', source: url}},
    ]);
    expect(extraMsg).toBe('a random sample of 2 songs was taken');
  });

  it('routes a Spotify URI through Spotify API fallback when Odesli and embed are unavailable', async () => {
    const {getSongs, spotifyAPI, youtubeAPI} = makeGetSongsHarness();
    const result = [makeSong('Spotify result', 'spotify-result')];
    const url = 'spotify:track:track-id';
    spotifyAPI.getTrack.mockResolvedValue({name: 'Spotify song', artist: 'Spotify artist'});
    youtubeAPI.search.mockResolvedValue(result);

    await expect(getSongs.getSongs(url, 20, false)).resolves.toEqual([result, '']);
    expect(spotifyAPI.getTrack).toHaveBeenCalledWith(url);
    expect(youtubeAPI.search).toHaveBeenCalledWith('Spotify artist - Spotify song', false);
    expect(youtubeAPI.search).not.toHaveBeenCalledWith(url, false);
  });

  it('falls back to embed and then Odesli metadata when Odesli returns no youtubeMusic URL', async () => {
    dependencyMocks.hasOdesliApiKey.mockReturnValue(true);
    const youtubeAPI = {
      search: vi.fn().mockResolvedValue([makeSong('Odesli metadata match', 'meta-id')]),
      getVideo: vi.fn().mockResolvedValue([]),
      getPlaylist: vi.fn().mockResolvedValue([]),
    };
    const getSongs = new GetSongs(youtubeAPI as never);
    const url = 'https://open.spotify.com/intl-es/track/4cOdK2wGLETKBW3PvgPWqT?si=123';
    dependencyMocks.resolveOdesliTrack.mockResolvedValue({
      youtubeMusicUrl: null,
      title: 'Rare Track',
      artist: 'Indie Artist',
    });
    dependencyMocks.fetchSpotifyEmbed.mockRejectedValue(new Error('embed blocked'));

    await expect(getSongs.getSongs(url, 20, false)).resolves.toEqual([
      [makeSong('Odesli metadata match', 'meta-id')],
      '',
    ]);
    expect(dependencyMocks.resolveOdesliTrack).toHaveBeenCalledWith('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT');
    expect(dependencyMocks.fetchSpotifyEmbed).toHaveBeenCalledWith({
      type: 'track',
      id: '4cOdK2wGLETKBW3PvgPWqT',
      canonicalUrl: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
      embedUrl: 'https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT',
    });
    expect(youtubeAPI.search).toHaveBeenCalledWith('Indie Artist - Rare Track', false);
  });

  it('falls back to Spotify embed when both YouTube API and yt-dlp fail on the Odesli youtubeMusic URL', async () => {
    dependencyMocks.hasOdesliApiKey.mockReturnValue(true);
    const youtubeAPI = {
      search: vi.fn().mockResolvedValue([makeSong('Search fallback', 'search-id')]),
      getVideo: vi.fn().mockRejectedValue(new Error('video private')),
      getPlaylist: vi.fn().mockResolvedValue([]),
    };
    const getSongs = new GetSongs(youtubeAPI as never);
    const url = 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT';
    dependencyMocks.resolveOdesliTrack.mockResolvedValue({
      youtubeMusicUrl: 'https://music.youtube.com/watch?v=brokenid123',
    });
    dependencyMocks.getYouTubeMetadata.mockRejectedValue(new Error('yt-dlp failed'));
    dependencyMocks.fetchSpotifyEmbed.mockResolvedValue({
      tracks: [{artist: 'Rick Astley', name: 'Never Gonna Give You Up'}],
    });

    await expect(getSongs.getSongs(url, 20, false)).resolves.toEqual([
      [makeSong('Search fallback', 'search-id')],
      '',
    ]);
    expect(youtubeAPI.search).toHaveBeenCalledWith('Rick Astley - Never Gonna Give You Up', false);
  });

  it('caches successful Odesli lookups with a 1-hour TTL and does not cache rate-limit errors', async () => {
    dependencyMocks.hasOdesliApiKey.mockReturnValue(true);
    const store = new Map<string, unknown>();
    const cache = {
      wrap: vi.fn(async (fn: (arg: string) => Promise<unknown>, arg: string, options: {key: string; expiresIn: number}) => {
        if (store.has(options.key)) {
          return store.get(options.key);
        }

        const value = await fn(arg);
        store.set(options.key, value);
        return value;
      }),
    };
    const youtubeAPI = {
      search: vi.fn().mockResolvedValue([makeSong('Search fallback', 'search-id')]),
      getVideo: vi.fn().mockResolvedValue([makeSong('Exact match', 'dQw4w9WgXcQ')]),
      getPlaylist: vi.fn().mockResolvedValue([]),
    };
    const getSongs = new GetSongs(youtubeAPI as never, undefined, cache as never);
    const url = 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT';

    // First attempt hits 429 and falls back without poisoning cache.
    dependencyMocks.resolveOdesliTrack.mockRejectedValueOnce(new Error('429 Too Many Requests'));
    dependencyMocks.fetchSpotifyEmbed.mockResolvedValueOnce({
      tracks: [{artist: 'Rick Astley', name: 'Never Gonna Give You Up'}],
    });
    await getSongs.getSongs(url, 20, false);
    expect(store.size).toBe(0);

    // Second attempt succeeds and caches under odesli:<canonicalUrl> for 1 hour.
    dependencyMocks.resolveOdesliTrack.mockResolvedValueOnce({
      youtubeMusicUrl: 'https://music.youtube.com/watch?v=dQw4w9WgXcQ',
    });
    await getSongs.getSongs(url, 20, false);
    expect(cache.wrap).toHaveBeenLastCalledWith(
      expect.any(Function),
      url,
      {expiresIn: 3600, key: `odesli:${url}`},
    );
    expect(store.size).toBe(1);

    // Third attempt uses cached Odesli response without calling resolveOdesliTrack again.
    await getSongs.getSongs(url, 20, false);
    expect(dependencyMocks.resolveOdesliTrack).toHaveBeenCalledTimes(2);
    expect(youtubeAPI.getVideo).toHaveBeenCalledTimes(2);
  });

  it('propagates embed errors without searching the literal URL when SpotifyAPI is not configured', async () => {
    const youtubeAPI = {
      search: vi.fn().mockResolvedValue([makeSong('Wrong fallback')]),
      getVideo: vi.fn().mockResolvedValue([]),
      getPlaylist: vi.fn().mockResolvedValue([]),
    };
    const getSongs = new GetSongs(youtubeAPI as never);
    const embedError = new Error('Spotify embed unavailable');
    dependencyMocks.fetchSpotifyEmbed.mockRejectedValue(embedError);

    await expect(getSongs.getSongs('https://open.spotify.com/playlist/missing', 20, false)).rejects.toBe(embedError);
    expect(youtubeAPI.search).not.toHaveBeenCalled();
  });

  it('routes a direct-stream URL through ffprobe', async () => {
    const {getSongs, youtubeAPI} = makeGetSongsHarness();
    const url = 'https://radio.example/live.m3u8';

    const [songs, extraMessage] = await getSongs.getSongs(url, 20, false);

    expect(songs).toEqual([expect.objectContaining({
      url,
      title: url,
      artist: url,
      isLive: true,
    })]);
    expect(extraMessage).toBe('');
    expect(dependencyMocks.ffprobe).toHaveBeenCalledWith(url, ['-v', 'error'], expect.any(Function));
    expect(youtubeAPI.search).not.toHaveBeenCalled();
  });

  it('propagates a YouTube provider rejection without searching the literal URL', async () => {
    const {getSongs, youtubeAPI} = makeGetSongsHarness();
    const error = new Error('YouTube provider failed');
    const url = 'https://www.youtube.com/watch?v=abcdefghijk';
    youtubeAPI.getVideo.mockRejectedValue(error);
    youtubeAPI.search.mockResolvedValue([makeSong('Wrong fallback')]);

    await expect(getSongs.getSongs(url, 20, false)).rejects.toBe(error);
    expect(youtubeAPI.search).not.toHaveBeenCalled();
  });

  it('propagates a Spotify provider rejection without searching the literal URL', async () => {
    const {getSongs, spotifyAPI, youtubeAPI} = makeGetSongsHarness();
    const error = new Error('Spotify provider failed');
    const url = 'spotify:track:track-id';
    spotifyAPI.getTrack.mockRejectedValue(error);
    youtubeAPI.search.mockResolvedValue([makeSong('Wrong fallback')]);

    await expect(getSongs.getSongs(url, 20, false)).rejects.toBe(error);
    expect(youtubeAPI.search).not.toHaveBeenCalled();
  });

  it.each([
    'http://radio.example/live.m3u8',
    'https://radio.example/live.m3u8',
  ])('propagates an ffprobe rejection for %s without searching the literal URL', async url => {
    const {getSongs, youtubeAPI} = makeGetSongsHarness();
    const error = new Error('ffprobe failed');
    dependencyMocks.ffprobe.mockImplementation((_url, _options, callback) => callback(error));
    youtubeAPI.search.mockResolvedValue([makeSong('Wrong fallback')]);

    await expect(getSongs.getSongs(url, 20, false)).rejects.toBe(error);
    expect(youtubeAPI.search).not.toHaveBeenCalled();
  });
});

describe('GetSongs collection limits and conversion accounting', () => {
  it('caps a YouTube playlist in source order', async () => {
    const {getSongs, youtubeAPI} = makeGetSongsHarness();
    const playlist = [makeSong('First'), makeSong('Second'), makeSong('Third')];
    youtubeAPI.getPlaylist.mockResolvedValue(playlist);

    await expect(getSongs.getSongs('https://www.youtube.com/playlist?list=PL123', 2, false))
      .resolves.toEqual([[playlist[0], playlist[1]], '']);
    expect(youtubeAPI.getPlaylist).toHaveBeenCalledWith('PL123', false, 2);
  });

  it('counts a fulfilled empty Spotify conversion as one song not found', async () => {
    const {getSongs, spotifyAPI, youtubeAPI} = makeGetSongsHarness();
    spotifyAPI.getTrack.mockResolvedValue({name: 'Missing song', artist: 'Missing artist'});
    youtubeAPI.search.mockResolvedValue([]);

    await expect(getSongs.getSongs('spotify:track:missing-id', 20, false))
      .resolves.toEqual([[], '1 song was not found']);
  });
});

describe('SpotifyAPI album pagination', () => {
  it('collects every album page before applying the configured sample limit', async () => {
    const firstTrack = {name: 'First', artists: [{name: 'First artist'}]};
    const secondTrack = {name: 'Second', artists: [{name: 'Second artist'}]};
    const spotify = {
      getAlbum: vi.fn().mockResolvedValue({
        body: {name: 'Album', href: 'https://open.spotify.com/album/album-id'},
      }),
      getAlbumTracks: vi.fn()
        .mockResolvedValueOnce({
          body: {
            items: [firstTrack],
            next: 'https://api.spotify.com/v1/albums/album-id/tracks?offset=1&limit=1',
          },
        })
        .mockResolvedValueOnce({
          body: {items: [secondTrack], next: null},
        }),
    };
    dependencyMocks.shuffle.mockImplementation((tracks: unknown[]) => [...tracks].reverse());
    const spotifyAPI = new SpotifyAPI({spotify} as never);

    await expect(spotifyAPI.getAlbum('spotify:album:album-id', 1)).resolves.toEqual([
      [{name: 'Second', artist: 'Second artist'}],
      {title: 'Album', source: 'https://open.spotify.com/album/album-id'},
    ]);
    expect(spotify.getAlbumTracks).toHaveBeenNthCalledWith(1, 'album-id', {limit: 50});
    expect(spotify.getAlbumTracks).toHaveBeenNthCalledWith(2, 'album-id', {limit: 1, offset: 1});
    expect(dependencyMocks.shuffle).toHaveBeenCalledWith([firstTrack, secondTrack]);
  });
});
