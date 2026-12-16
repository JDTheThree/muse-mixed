import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => {
  const got = Object.assign(vi.fn(), {
    post: vi.fn(),
  });
  return {got};
});

vi.mock('got', () => ({
  default: mocks.got,
}));

import {
  fetchSpotifyEmbed,
  formatSpotifySearchQuery,
  parseSpotifyEmbedNextData,
  parseSpotifyUrl,
  parseYouTubeMusicSearchResponse,
  pickBestYouTubeMusicCandidate,
  resolveOdesliTrack,
  searchYouTubeMusicSong,
} from '../src/utils/spotify-links.js';

const wrapNextData = (payload: unknown) =>
  `<!doctype html><html><head></head><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(payload)}</script></body></html>`;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('parseSpotifyUrl', () => {
  it('parses standard, localized, embed, legacy user, and URI Spotify links', () => {
    expect(parseSpotifyUrl('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=abc')).toEqual({
      type: 'track',
      id: '4cOdK2wGLETKBW3PvgPWqT',
      canonicalUrl: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
      embedUrl: 'https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT',
    });

    expect(parseSpotifyUrl('https://open.spotify.com/intl-en/track/4cOdK2wGLETKBW3PvgPWqT')).toEqual({
      type: 'track',
      id: '4cOdK2wGLETKBW3PvgPWqT',
      canonicalUrl: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
      embedUrl: 'https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT',
    });

    expect(parseSpotifyUrl('https://open.spotify.com/embed/playlist/37i9dQZF1DXcBWIGoYBM5M')).toEqual({
      type: 'playlist',
      id: '37i9dQZF1DXcBWIGoYBM5M',
      canonicalUrl: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M',
      embedUrl: 'https://open.spotify.com/embed/playlist/37i9dQZF1DXcBWIGoYBM5M',
    });

    expect(parseSpotifyUrl('https://open.spotify.com/user/spotify/playlist/37i9dQZF1DXcBWIGoYBM5M')).toEqual({
      type: 'playlist',
      id: '37i9dQZF1DXcBWIGoYBM5M',
      canonicalUrl: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M',
      embedUrl: 'https://open.spotify.com/embed/playlist/37i9dQZF1DXcBWIGoYBM5M',
    });

    expect(parseSpotifyUrl('spotify:album:1DFixLWuPkv3KT3TnV35m3')).toEqual({
      type: 'album',
      id: '1DFixLWuPkv3KT3TnV35m3',
      canonicalUrl: 'https://open.spotify.com/album/1DFixLWuPkv3KT3TnV35m3',
      embedUrl: 'https://open.spotify.com/embed/album/1DFixLWuPkv3KT3TnV35m3',
    });

    expect(parseSpotifyUrl('spotify:user:spotify:playlist:37i9dQZF1DXcBWIGoYBM5M')).toEqual({
      type: 'playlist',
      id: '37i9dQZF1DXcBWIGoYBM5M',
      canonicalUrl: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M',
      embedUrl: 'https://open.spotify.com/embed/playlist/37i9dQZF1DXcBWIGoYBM5M',
    });
  });

  it('returns null for unsupported Spotify resources and non-Spotify URLs', () => {
    expect(parseSpotifyUrl('https://open.spotify.com/episode/abc123')).toBeNull();
    expect(parseSpotifyUrl('https://example.com/track/abc123')).toBeNull();
    expect(parseSpotifyUrl('not a url')).toBeNull();
  });
});

describe('formatSpotifySearchQuery', () => {
  it('formats "Artist - Track Title" and normalizes whitespace', () => {
    expect(formatSpotifySearchQuery({artist: 'Daft\u00a0Punk', name: 'Get Lucky'})).toBe('Daft Punk - Get Lucky');
    expect(formatSpotifySearchQuery({artist: '', name: 'Instrumental'})).toBe('Instrumental');
  });
});

describe('resolveOdesliTrack', () => {
  it('queries api.song.link with retries disabled and extracts the youtubeMusic URL', async () => {
    mocks.got.mockReturnValue({
      json: vi.fn().mockResolvedValue({
        entityUniqueId: 'SPOTIFY_SONG::4cOdK2wGLETKBW3PvgPWqT',
        linksByPlatform: {
          spotify: {
            url: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
            entityUniqueId: 'SPOTIFY_SONG::4cOdK2wGLETKBW3PvgPWqT',
          },
          youtubeMusic: {
            url: 'https://music.youtube.com/watch?v=dQw4w9WgXcQ',
            entityUniqueId: 'YOUTUBE_SONG::dQw4w9WgXcQ',
          },
        },
        entitiesByUniqueId: {
          'SPOTIFY_SONG::4cOdK2wGLETKBW3PvgPWqT': {
            title: 'Never Gonna Give You Up',
            artistName: 'Rick Astley',
            thumbnailUrl: 'https://i.scdn.co/image/art',
          },
        },
      }),
    });

    const result = await resolveOdesliTrack('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT');

    expect(mocks.got).toHaveBeenCalledWith('https://api.song.link/v1-alpha.1/links', {
      searchParams: {url: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT'},
      timeout: {request: 10_000},
      retry: {limit: 0},
    });
    expect(result).toEqual({
      youtubeMusicUrl: 'https://music.youtube.com/watch?v=dQw4w9WgXcQ',
      title: 'Never Gonna Give You Up',
      artist: 'Rick Astley',
      thumbnailUrl: 'https://i.scdn.co/image/art',
    });
  });

  it('returns null youtubeMusicUrl when Odesli has no YouTube Music match', async () => {
    mocks.got.mockReturnValue({
      json: vi.fn().mockResolvedValue({
        linksByPlatform: {},
        entitiesByUniqueId: {},
      }),
    });

    const result = await resolveOdesliTrack('https://open.spotify.com/track/missing');
    expect(result.youtubeMusicUrl).toBeNull();
  });

  it('includes ODESLI_API_KEY as the key query parameter when configured', async () => {
    const previousKey = process.env.ODESLI_API_KEY;
    process.env.ODESLI_API_KEY = '  my-odesli-key  ';
    mocks.got.mockReturnValue({
      json: vi.fn().mockResolvedValue({
        linksByPlatform: {
          youtubeMusic: {url: 'https://music.youtube.com/watch?v=dQw4w9WgXcQ'},
        },
        entitiesByUniqueId: {},
      }),
    });

    try {
      await resolveOdesliTrack('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT');
      expect(mocks.got).toHaveBeenCalledWith('https://api.song.link/v1-alpha.1/links', {
        searchParams: {
          url: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
          key: 'my-odesli-key',
        },
        timeout: {request: 10_000},
        retry: {limit: 0},
      });
    } finally {
      if (previousKey === undefined) {
        delete process.env.ODESLI_API_KEY;
      } else {
        process.env.ODESLI_API_KEY = previousKey;
      }
    }
  });
});

describe('Spotify embed __NEXT_DATA__ parsing', () => {
  it('extracts track artist and title from a track embed page', () => {
    const parsed = parseSpotifyUrl('https://open.spotify.com/track/track-1')!;
    const html = wrapNextData({
      props: {
        pageProps: {
          state: {
            data: {
              entity: {
                type: 'track',
                name: 'Get Lucky',
                duration: 248_000,
                artists: [{name: 'Daft Punk'}, {name: 'Pharrell Williams'}],
              },
            },
          },
        },
      },
    });

    expect(parseSpotifyEmbedNextData(html, parsed)).toEqual({
      tracks: [{name: 'Get Lucky', artist: 'Daft Punk, Pharrell Williams', durationMs: 248_000}],
    });
  });

  it('extracts track metadata from subtitle when artists array is absent', () => {
    const parsed = parseSpotifyUrl('https://open.spotify.com/track/track-2')!;
    const html = wrapNextData({
      props: {
        pageProps: {
          state: {
            data: {
              entity: {
                type: 'track',
                title: 'Instant Crush',
                subtitle: 'Daft\u00a0Punk, Julian Casablancas',
              },
            },
          },
        },
      },
    });

    expect(parseSpotifyEmbedNextData(html, parsed)).toEqual({
      tracks: [{name: 'Instant Crush', artist: 'Daft Punk, Julian Casablancas'}],
    });
  });

  it('extracts album and artist embeds and falls back to the parent artist when track items omit subtitle', () => {
    const albumParsed = parseSpotifyUrl('https://open.spotify.com/album/alb-1')!;
    const albumHtml = wrapNextData({
      props: {
        pageProps: {
          state: {
            data: {
              entity: {
                type: 'album',
                name: 'Discovery',
                subtitle: 'Daft Punk',
                trackList: [
                  {title: 'One More Time'},
                  {title: 'Aerodynamic', subtitle: 'Daft Punk'},
                ],
              },
            },
          },
        },
      },
    });

    expect(parseSpotifyEmbedNextData(albumHtml, albumParsed)).toEqual({
      tracks: [
        {name: 'One More Time', artist: 'Daft Punk'},
        {name: 'Aerodynamic', artist: 'Daft Punk'},
      ],
      playlist: {
        title: 'Discovery',
        source: 'https://open.spotify.com/album/alb-1',
      },
    });

    const artistParsed = parseSpotifyUrl('https://open.spotify.com/artist/art-1')!;
    const artistHtml = wrapNextData({
      props: {
        pageProps: {
          state: {
            data: {
              entity: {
                type: 'artist',
                name: 'Justice',
                trackList: [
                  {title: 'Genesis'},
                ],
              },
            },
          },
        },
      },
    });

    expect(parseSpotifyEmbedNextData(artistHtml, artistParsed)).toEqual({
      tracks: [{name: 'Genesis', artist: 'Justice'}],
      playlist: undefined,
    });
  });

  it('extracts playlist title and trackList entries (normalizing non-breaking spaces)', async () => {
    const parsed = parseSpotifyUrl('https://open.spotify.com/playlist/pl-1')!;
    const html = wrapNextData({
      props: {
        pageProps: {
          state: {
            data: {
              entity: {
                type: 'playlist',
                name: 'Road Trip',
                trackList: [
                  {title: 'Song One', subtitle: 'Artist A,\u00a0Artist B'},
                  {title: 'Song Two', subtitle: 'Artist C'},
                ],
              },
            },
          },
        },
      },
    });
    mocks.got.mockReturnValue({text: vi.fn().mockResolvedValue(html)});

    const result = await fetchSpotifyEmbed(parsed);

    expect(mocks.got).toHaveBeenCalledWith('https://open.spotify.com/embed/playlist/pl-1', expect.objectContaining({
      retry: {limit: 0},
    }));
    expect(result).toEqual({
      tracks: [
        {name: 'Song One', artist: 'Artist A, Artist B'},
        {name: 'Song Two', artist: 'Artist C'},
      ],
      playlist: {
        title: 'Road Trip',
        source: 'https://open.spotify.com/playlist/pl-1',
      },
    });
  });

  it('throws clear errors when __NEXT_DATA__ is missing or malformed', () => {
    const parsed = parseSpotifyUrl('https://open.spotify.com/track/track-1')!;
    expect(() => parseSpotifyEmbedNextData('<html></html>', parsed)).toThrow('__NEXT_DATA__');
    expect(() => parseSpotifyEmbedNextData('<script id="__NEXT_DATA__">{bad json</script>', parsed)).toThrow('parse __NEXT_DATA__');
  });
});

describe('YouTube Music Innertube song matching', () => {
  const makeRenderer = (videoId: string, title: string, artist: string, album: string, duration: string) => ({
    musicResponsiveListItemRenderer: {
      overlay: {
        musicItemThumbnailOverlayRenderer: {
          content: {
            musicPlayButtonRenderer: {
              playNavigationEndpoint: {
                watchEndpoint: {videoId},
              },
            },
          },
        },
      },
      flexColumns: [
        {musicResponsiveListItemFlexColumnRenderer: {text: {runs: [{text: title}]}}},
        {
          musicResponsiveListItemFlexColumnRenderer: {
            text: {
              runs: [{text: artist}, {text: ' • '}, {text: album}, {text: ' • '}, {text: duration}],
            },
          },
        },
      ],
      thumbnail: {
        musicThumbnailRenderer: {
          thumbnail: {
            thumbnails: [{url: `https://yt3.example/${videoId}.jpg`}],
          },
        },
      },
    },
  });

  it('parses YouTube Music Songs shelf items and matches the version closest to Spotify duration', async () => {
    const response = {
      contents: {
        tabbedSearchResultsRenderer: {
          tabs: [{
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [{
                    musicShelfRenderer: {
                      contents: [
                        makeRenderer('4D7u5KF7SP8', 'Get Lucky (Album Version)', 'Daft Punk', 'Random Access Memories', '6:10'),
                        makeRenderer('Rgrt_8mXrK8', 'Get Lucky (Radio Edit)', 'Daft Punk', 'Get Lucky', '4:09'),
                      ],
                    },
                  }],
                },
              },
            },
          }],
        },
      },
    };

    const candidates = parseYouTubeMusicSearchResponse(response);
    expect(candidates).toHaveLength(2);
    expect(pickBestYouTubeMusicCandidate(candidates, 248_000)?.videoId).toBe('Rgrt_8mXrK8');
    expect(pickBestYouTubeMusicCandidate(candidates, 369_000)?.videoId).toBe('4D7u5KF7SP8');

    mocks.got.post.mockReturnValue({json: vi.fn().mockResolvedValue(response)});
    const song = await searchYouTubeMusicSong('Daft Punk - Get Lucky', 248_000);

    expect(mocks.got.post).toHaveBeenCalledWith(
      'https://music.youtube.com/youtubei/v1/search?prettyPrint=false',
      expect.objectContaining({
        retry: {limit: 0},
        json: expect.objectContaining({
          query: 'Daft Punk - Get Lucky',
        }),
      }),
    );
    expect(song).toEqual({
      source: 0,
      url: 'Rgrt_8mXrK8',
      title: 'Get Lucky (Radio Edit)',
      artist: 'Daft Punk',
      length: 249,
      offset: 0,
      playlist: null,
      isLive: false,
      thumbnailUrl: 'https://yt3.example/Rgrt_8mXrK8.jpg',
    });
  });
});
