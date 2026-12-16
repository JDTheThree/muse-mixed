import {inject, injectable, optional} from 'inversify';
import shuffle from 'array-shuffle';
import getYouTubeID from 'get-youtube-id';
import {SongMetadata, QueuedPlaylist, MediaSource} from './player.js';
import {TYPES} from '../types.js';
import ffmpeg from 'fluent-ffmpeg';
import YoutubeAPI from './youtube-api.js';
import SpotifyAPI, {SpotifyTrack} from './spotify-api.js';
import KeyValueCacheProvider from './key-value-cache.js';
import TrackResolutionCache from './track-resolution-cache.js';
import {URL} from 'node:url';
import {getSoundCloudMetadata, getYouTubeMetadata, YtDlpMediaUnavailableError} from '../utils/yt-dlp.js';
import {ONE_HOUR_IN_SECONDS} from '../utils/constants.js';
import debug from '../utils/debug.js';
import {
  fetchSpotifyEmbed,
  formatSpotifySearchQuery,
  hasOdesliApiKey,
  OdesliResolution,
  ParsedSpotifyUrl,
  parseSpotifyUrl,
  resolveOdesliTrack,
  searchYouTubeMusicSong,
} from '../utils/spotify-links.js';
import pLimit from 'p-limit';

@injectable()
export default class {
  private readonly youtubeAPI: YoutubeAPI;
  private readonly spotifyAPI?: SpotifyAPI;
  private readonly cache?: KeyValueCacheProvider;
  private readonly trackResolutionCache?: TrackResolutionCache;

  constructor(
    @inject(TYPES.Services.YoutubeAPI) youtubeAPI: YoutubeAPI,
    @inject(TYPES.Services.SpotifyAPI) @optional() spotifyAPI?: SpotifyAPI,
    @inject(TYPES.KeyValueCache) @optional() cache?: KeyValueCacheProvider,
    @inject(TYPES.Services.TrackResolutionCache) @optional() trackResolutionCache?: TrackResolutionCache,
  ) {
    this.youtubeAPI = youtubeAPI;
    this.spotifyAPI = spotifyAPI;
    this.cache = cache;
    this.trackResolutionCache = trackResolutionCache;
  }

  async getSongs(query: string, playlistLimit: number, shouldSplitChapters: boolean): Promise<[SongMetadata[], string]> {
    const newSongs: SongMetadata[] = [];
    let extraMsg = '';
    let url: URL | undefined;

    // Test if it's a complete URL
    try {
      url = new URL(query);
    } catch (_: unknown) {
      url = undefined;
    }

    const supportedProtocols = ['http:', 'https:', 'spotify:'];

    if (!url || !supportedProtocols.includes(url.protocol)) {
      // Not a supported provider URL, so search YouTube as free text.
      const songs = await this.youtubeVideoSearch(query, shouldSplitChapters);

      if (songs) {
        newSongs.push(...songs);
      } else {
        throw new Error('that doesn\'t exist');
      }

      return [newSongs, extraMsg];
    }

    const YOUTUBE_HOSTS = [
      'www.youtube.com',
      'youtu.be',
      'youtube.com',
      'music.youtube.com',
      'www.music.youtube.com',
    ];

    if (YOUTUBE_HOSTS.includes(url.host)) {
      // YouTube source
      if (url.searchParams.get('list')) {
        // YouTube playlist
        const songs = await this.youtubePlaylist(url.searchParams.get('list')!, shouldSplitChapters, playlistLimit);
        newSongs.push(...songs.slice(0, playlistLimit));
      } else {
        const songs = await this.youtubeVideo(url.href, shouldSplitChapters);

        if (songs) {
          newSongs.push(...songs);
        } else {
          throw new Error('that doesn\'t exist');
        }
      }
    } else if (['soundcloud.com', 'www.soundcloud.com', 'm.soundcloud.com', 'on.soundcloud.com', 'snd.sc'].includes(url.host)) {
      newSongs.push(...await this.soundCloudSource(url.href, playlistLimit));
    } else if (url.protocol === 'spotify:' || url.host === 'open.spotify.com') {
      const [convertedSongs, nSongsNotFound, totalSongs] = await this.spotifySource(query, playlistLimit, shouldSplitChapters);

      if (totalSongs > playlistLimit) {
        extraMsg = `a random sample of ${playlistLimit} songs was taken`;
      }

      if (totalSongs > playlistLimit && nSongsNotFound !== 0) {
        extraMsg += ' and ';
      }

      if (nSongsNotFound !== 0) {
        if (nSongsNotFound === 1) {
          extraMsg += '1 song was not found';
        } else {
          extraMsg += `${nSongsNotFound.toString()} songs were not found`;
        }
      }

      newSongs.push(...convertedSongs);
    } else {
      const song = await this.httpLiveStream(query);

      if (song) {
        newSongs.push(song);
      } else {
        throw new Error('that doesn\'t exist');
      }
    }

    return [newSongs, extraMsg];
  }

  private async resolveCachedTrack(
    cached: SongMetadata,
    shouldSplitChapters: boolean,
  ): Promise<SongMetadata[] | null> {
    if (!shouldSplitChapters) {
      return [cached];
    }

    try {
      const songs = await this.youtubeAPI.getVideo(cached.url, true);
      if (songs.length > 0) {
        return songs;
      }
    } catch (error: unknown) {
      debug('Cached YouTube video %s unavailable during chapter lookup: %O', cached.url, error);
    }

    await this.trackResolutionCache?.evictByYouTubeUrl(cached.url);
    return null;
  }

  private async youtubeVideoSearch(query: string, shouldSplitChapters: boolean): Promise<SongMetadata[]> {
    const cached = await this.trackResolutionCache?.getKeywordTrack(query);
    if (cached) {
      const resolved = await this.resolveCachedTrack(cached, shouldSplitChapters);
      if (resolved) {
        return resolved;
      }
    }

    const songs = await this.youtubeAPI.search(query, shouldSplitChapters);
    if (!shouldSplitChapters && songs.length === 1) {
      await this.trackResolutionCache?.setKeywordTrack(query, songs[0]);
    }

    return songs;
  }

  private async youtubeVideo(url: string, shouldSplitChapters: boolean): Promise<SongMetadata[]> {
    return this.youtubeAPI.getVideo(url, shouldSplitChapters);
  }

  private async youtubePlaylist(listId: string, shouldSplitChapters: boolean, playlistLimit: number): Promise<SongMetadata[]> {
    return this.youtubeAPI.getPlaylist(listId, shouldSplitChapters, playlistLimit);
  }

  private async spotifySource(url: string, playlistLimit: number, shouldSplitChapters: boolean): Promise<[SongMetadata[], number, number]> {
    const parsed = parseSpotifyUrl(url);
    if (!parsed) {
      return [[], 0, 0];
    }

    if (parsed.type === 'track') {
      return this.resolveSpotifyTrack(url, parsed, shouldSplitChapters);
    }

    return this.resolveSpotifyCollection(url, {...parsed, type: parsed.type}, playlistLimit, shouldSplitChapters);
  }

  private async lookupOdesliTrack(canonicalUrl: string): Promise<OdesliResolution | null> {
    if (!hasOdesliApiKey()) {
      return null;
    }

    try {
      if (this.cache) {
        return await this.cache.wrap(
          resolveOdesliTrack,
          canonicalUrl,
          {
            expiresIn: ONE_HOUR_IN_SECONDS,
            key: `odesli:${canonicalUrl}`,
          },
        );
      }

      return await resolveOdesliTrack(canonicalUrl);
    } catch (error: unknown) {
      debug('Odesli lookup failed for %s: %O', canonicalUrl, error);
      return null;
    }
  }

  private async resolveYouTubeMusicTrack(
    youtubeMusicUrl: string,
    shouldSplitChapters: boolean,
    odesli: OdesliResolution,
  ): Promise<SongMetadata[]> {
    try {
      const songs = await this.youtubeAPI.getVideo(youtubeMusicUrl, shouldSplitChapters);
      if (songs.length > 0) {
        return songs;
      }
    } catch (error: unknown) {
      debug('YouTube API lookup failed for Odesli URL %s: %O', youtubeMusicUrl, error);
    }

    try {
      const metadata = await getYouTubeMetadata(youtubeMusicUrl);
      const title = metadata.title ?? odesli.title;
      if (!title) {
        return [];
      }

      return [{
        url: getYouTubeID(youtubeMusicUrl) ?? youtubeMusicUrl,
        source: MediaSource.Youtube,
        isLive: Boolean(metadata.is_live ?? (metadata.live_status === 'is_live')),
        title,
        artist: metadata.artist ?? metadata.uploader ?? odesli.artist ?? 'YouTube Music',
        length: Math.max(0, metadata.duration ?? 0),
        offset: 0,
        playlist: null,
        thumbnailUrl: metadata.thumbnail ?? odesli.thumbnailUrl ?? null,
      }];
    } catch (error: unknown) {
      debug('yt-dlp metadata lookup failed for Odesli URL %s: %O', youtubeMusicUrl, error);
      return [];
    }
  }

  private async resolveSpotifyTrack(
    originalUrl: string,
    parsed: ParsedSpotifyUrl,
    shouldSplitChapters: boolean,
  ): Promise<[SongMetadata[], number, number]> {
    const cached = await this.trackResolutionCache?.getSpotifyTrack(parsed.canonicalUrl);
    if (cached) {
      const resolved = await this.resolveCachedTrack(cached, shouldSplitChapters);
      if (resolved) {
        return [resolved, 0, 1];
      }
    }

    const odesli = await this.lookupOdesliTrack(parsed.canonicalUrl);
    if (odesli?.youtubeMusicUrl) {
      const directSongs = await this.resolveYouTubeMusicTrack(
        odesli.youtubeMusicUrl,
        shouldSplitChapters,
        odesli,
      );
      if (directSongs.length > 0) {
        if (!shouldSplitChapters && directSongs.length === 1) {
          await this.trackResolutionCache?.setSpotifyTrack(parsed.canonicalUrl, directSongs[0]);
        }

        return [directSongs, 0, 1];
      }
    }

    let tracks: SpotifyTrack[];
    try {
      ({tracks} = await fetchSpotifyEmbed(parsed));
    } catch (embedError: unknown) {
      if (this.spotifyAPI) {
        tracks = [await this.spotifyAPI.getTrack(originalUrl)];
      } else if (odesli?.title) {
        tracks = [{name: odesli.title, artist: odesli.artist ?? ''}];
      } else {
        throw embedError;
      }
    }

    const [songs, nSongsNotFound, totalSongs] = await this.spotifyToYouTube(tracks, shouldSplitChapters);
    if (!shouldSplitChapters && songs.length === 1) {
      await this.trackResolutionCache?.setSpotifyTrack(parsed.canonicalUrl, songs[0]);
    }

    return [songs, nSongsNotFound, totalSongs];
  }

  private async resolveSpotifyCollection(
    originalUrl: string,
    parsed: ParsedSpotifyUrl & {type: Exclude<ParsedSpotifyUrl['type'], 'track'>},
    playlistLimit: number,
    shouldSplitChapters: boolean,
  ): Promise<[SongMetadata[], number, number]> {
    let tracks: SpotifyTrack[];
    let playlist: QueuedPlaylist | undefined;

    try {
      ({tracks, playlist} = await fetchSpotifyEmbed(parsed));
    } catch (embedError: unknown) {
      if (!this.spotifyAPI) {
        throw embedError;
      }

      ({tracks, playlist} = await this.fallbackToSpotifyAPI(originalUrl, parsed.type, playlistLimit));
    }

    const totalSongs = tracks.length;
    const sampledTracks = tracks.length > playlistLimit
      ? shuffle(tracks).slice(0, playlistLimit)
      : tracks;

    return this.spotifyToYouTube(sampledTracks, shouldSplitChapters, playlist, totalSongs);
  }

  private async fallbackToSpotifyAPI(
    originalUrl: string,
    type: Exclude<ParsedSpotifyUrl['type'], 'track'>,
    playlistLimit: number,
  ): Promise<{tracks: SpotifyTrack[]; playlist?: QueuedPlaylist}> {
    if (!this.spotifyAPI) {
      return {tracks: []};
    }

    switch (type) {
      case 'album': {
        const [tracks, playlist] = await this.spotifyAPI.getAlbum(originalUrl, playlistLimit);
        return {tracks, playlist};
      }

      case 'playlist': {
        const [tracks, playlist] = await this.spotifyAPI.getPlaylist(originalUrl, playlistLimit);
        return {tracks, playlist};
      }

      case 'artist': {
        const tracks = await this.spotifyAPI.getArtist(originalUrl, playlistLimit);
        return {tracks};
      }

      default: {
        return {tracks: []};
      }
    }
  }

  private async httpLiveStream(url: string): Promise<SongMetadata> {
    return new Promise((resolve, reject) => {
      ffmpeg(url).ffprobe(['-v', 'error'], (err, _) => {
        if (err) {
          reject(err);
          return;
        }

        resolve({
          url,
          source: MediaSource.HLS,
          isLive: true,
          title: url,
          artist: url,
          length: 0,
          offset: 0,
          playlist: null,
          thumbnailUrl: null,
        });
      });
    });
  }

  private async soundCloudSource(url: string, playlistLimit: number): Promise<SongMetadata[]> {
    const metadata = await getSoundCloudMetadata(url, playlistLimit);
    const playlist = metadata.entries ? {title: metadata.title ?? 'SoundCloud playlist', source: url} : null;
    const tracks = metadata.entries ?? [metadata];

    const limit = pLimit(4);
    const songs = await Promise.all(tracks.slice(0, playlistLimit).map(async track => limit(async () => {
      if (!track) {
        return [];
      }

      // Keep the page URL in the queue; signed audio URLs must be resolved at playback time.
      const trackUrl = playlist ? track.webpage_url ?? track.url : url;
      if (!trackUrl) {
        return [];
      }

      // Flat SoundCloud playlist entries can contain only a URL, with no title or duration.
      let details;
      try {
        details = playlist ? await getSoundCloudMetadata(trackUrl, 1) : track;
      } catch (error: unknown) {
        if (error instanceof YtDlpMediaUnavailableError) {
          return [];
        }

        throw error;
      }

      if (details.entries || !details.title) {
        return [];
      }

      return [{
        url: trackUrl,
        source: MediaSource.SoundCloud,
        isLive: false,
        title: details.title,
        artist: details.artist ?? details.uploader ?? 'SoundCloud',
        length: Math.max(0, details.duration ?? 0),
        offset: 0,
        playlist,
        thumbnailUrl: details.thumbnail ?? null,
      }];
    })));
    return songs.flat();
  }

  private async resolveSpotifyTrackToYouTube(
    track: SpotifyTrack,
    shouldSplitChapters: boolean,
  ): Promise<SongMetadata[]> {
    const searchQuery = formatSpotifySearchQuery(track);
    const cached = await this.trackResolutionCache?.getKeywordTrack(searchQuery);
    if (cached) {
      const resolved = await this.resolveCachedTrack(cached, shouldSplitChapters);
      if (resolved) {
        return resolved;
      }
    }

    try {
      const ytmSong = await searchYouTubeMusicSong(searchQuery, track.durationMs);
      if (ytmSong) {
        if (shouldSplitChapters) {
          try {
            const splitSongs = await this.youtubeAPI.getVideo(ytmSong.url, true);
            if (splitSongs.length > 0) {
              return splitSongs;
            }
          } catch (error: unknown) {
            debug('Chapter lookup failed for YouTube Music track %s: %O', ytmSong.url, error);
          }

          return [ytmSong];
        }

        await this.trackResolutionCache?.setKeywordTrack(searchQuery, ytmSong);
        return [ytmSong];
      }
    } catch (error: unknown) {
      debug('YouTube Music search failed for "%s": %O', searchQuery, error);
    }

    return this.youtubeVideoSearch(searchQuery, shouldSplitChapters);
  }

  private async spotifyToYouTube(
    tracks: SpotifyTrack[],
    shouldSplitChapters: boolean,
    playlist?: QueuedPlaylist | undefined,
    totalSongs = tracks.length,
  ): Promise<[SongMetadata[], number, number]> {
    const limit = pLimit(4);
    const promisedResults = tracks.map(async track => limit(async () => this.resolveSpotifyTrackToYouTube(track, shouldSplitChapters)));
    const searchResults = await Promise.allSettled(promisedResults);

    let nSongsNotFound = 0;

    // Count songs that couldn't be found
    const songs: SongMetadata[] = searchResults.reduce((accum: SongMetadata[], result) => {
      if (result.status === 'fulfilled') {
        if (result.value.length === 0) {
          nSongsNotFound++;
        }

        for (const v of result.value) {
          accum.push({
            ...v,
            ...(playlist ? {playlist} : {}),
          });
        }
      } else {
        nSongsNotFound++;
      }

      return accum;
    }, []);

    return [songs, nSongsNotFound, totalSongs];
  }
}
