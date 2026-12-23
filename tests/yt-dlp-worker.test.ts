import {promises as fs} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const execaMock = vi.hoisted(() => vi.fn());

vi.mock('execa', () => ({
  execa: execaMock,
}));

import {
  getSoundCloudMetadata,
  getYouTubeMediaSource,
  shutdownYtDlp,
  warmYtDlp,
  YtDlpMediaUnavailableError,
} from '../src/utils/yt-dlp.js';
import {resetYtDlpWorkerForTesting} from '../src/utils/yt-dlp-worker.js';

const ORIGINAL_ENV = {
  PYTHONPATH: process.env.PYTHONPATH,
  YT_DLP_PATH: process.env.YT_DLP_PATH,
  YT_DLP_WORKER: process.env.YT_DLP_WORKER,
  YT_DLP_COOKIES_PATH: process.env.YT_DLP_COOKIES_PATH,
  PLAYBACK_TIMING_LOGS: process.env.PLAYBACK_TIMING_LOGS,
};

const FAKE_YT_DLP_MODULE = `
import types

version = types.SimpleNamespace(__version__='2026.99.99')
_created_instances = 0


def parse_options(args):
    opts = {
        'check_formats': '--check-formats' in args,
        'no_check_formats': '--no-check-formats' in args,
        'extract_flat': '--flat-playlist' in args,
        'cookies': None,
    }
    if '--cookies' in args:
        idx = args.index('--cookies')
        opts['cookies'] = args[idx + 1]
    return (None, None, [], opts)


class YoutubeDL:
    def __init__(self, params):
        global _created_instances
        _created_instances += 1
        self.instance_id = _created_instances
        self.params = params
        self.logger = params.get('logger')
        self.closed = False

    def close(self):
        self.closed = True

    def extract_info(self, url, download=False):
        if 'unavailable1' in url:
            if self.logger:
                self.logger.error('ERROR: [youtube] unavailable1: Video unavailable')
            raise RuntimeError('Video unavailable')

        if 'formatfail1' in url and self.params.get('check_formats') and not self.params.get('no_check_formats'):
            if self.logger:
                self.logger.error('ERROR: Requested format is not available')
            raise RuntimeError('Requested format is not available')

        if 'soundcloud.com/artist/sets/album' in url:
            return {
                'title': 'Album',
                'entries': (
                    {'title': 'Track 1', 'url': 'https://soundcloud.com/artist/track-1', 'unused_blob': 'x' * 500},
                    {'title': 'Track 2', 'url': 'https://soundcloud.com/artist/track-2'},
                ),
            }

        return {
            'url': f'https://media.example/{self.instance_id}.webm?token=secret',
            'ext': 'webm',
            'acodec': 'opus',
            'http_headers': {'User-Agent': 'WarmWorkerTest', 'X-Instance': str(self.instance_id)},
            'is_live': False,
            'formats': [{'format_id': str(i)} for i in range(100)],
            'automatic_captions': {'en': [{'url': 'https://captions.example'}]},
        }

    def sanitize_info(self, info):
        return info
`;

const makeFakeVenv = async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'muse-yt-dlp-worker-test-'));
  const binDir = path.join(root, 'bin');
  const libDir = path.join(root, 'lib');
  await fs.mkdir(binDir, {recursive: true});
  await fs.mkdir(libDir, {recursive: true});

  await fs.writeFile(path.join(libDir, 'yt_dlp.py'), FAKE_YT_DLP_MODULE);

  const ytDlpPath = path.join(binDir, 'yt-dlp');
  await fs.writeFile(ytDlpPath, '#!/bin/sh\nexit 0\n');
  await fs.chmod(ytDlpPath, 0o755);

  const pythonPath = path.join(binDir, 'python');
  await fs.symlink('/usr/bin/python3', pythonPath);

  return {root, ytDlpPath, libDir};
};

let tempDirs: string[] = [];

beforeEach(() => {
  execaMock.mockReset();
  resetYtDlpWorkerForTesting();
  tempDirs = [];
});

afterEach(async () => {
  shutdownYtDlp();
  resetYtDlpWorkerForTesting();
  vi.restoreAllMocks();

  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  await Promise.all(tempDirs.map(async dir => fs.rm(dir, {recursive: true, force: true})));
});

describe('warm yt-dlp Python worker', () => {
  it('reuses a warm YoutubeDL instance across extractions, handles playlists, and logs sanitized timings', async () => {
    const venv = await makeFakeVenv();
    tempDirs.push(venv.root);
    process.env.YT_DLP_PATH = venv.ytDlpPath;
    process.env.YT_DLP_WORKER = 'true';
    process.env.PYTHONPATH = venv.libDir;
    process.env.PLAYBACK_TIMING_LOGS = 'true';
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const warmup = await warmYtDlp();
    expect(warmup).toEqual({started: true, version: '2026.99.99'});

    const first = await getYouTubeMediaSource('abcdefghijk');
    const second = await getYouTubeMediaSource('lmnopqrstuv');

    expect(first.url).toBe('https://media.example/1.webm?token=secret');
    expect(first.canCopyOpus).toBe(true);
    expect(first.headers['X-Instance']).toBe('1');
    // Second request reuses the pooled YoutubeDL instance (instance_id stays 1).
    expect(second.headers['X-Instance']).toBe('1');
    expect(execaMock).not.toHaveBeenCalled();

    const playlist = await getSoundCloudMetadata('https://soundcloud.com/artist/sets/album', 2);
    expect(playlist).toEqual({
      title: 'Album',
      entries: [
        {title: 'Track 1', url: 'https://soundcloud.com/artist/track-1'},
        {title: 'Track 2', url: 'https://soundcloud.com/artist/track-2'},
      ],
    });

    expect(log).toHaveBeenCalledWith(expect.stringContaining('[timing] yt-dlp mode=worker target=youtube:abcdefghijk'));
    expect(log.mock.calls.flat().join('\n')).not.toContain('token=secret');
  });

  it('classifies unavailable videos and falls back from --check-formats to --no-check-formats inside the worker', async () => {
    const venv = await makeFakeVenv();
    tempDirs.push(venv.root);
    process.env.YT_DLP_PATH = venv.ytDlpPath;
    process.env.YT_DLP_WORKER = 'true';
    process.env.PYTHONPATH = venv.libDir;

    await expect(getYouTubeMediaSource('unavailable1')).rejects.toBeInstanceOf(YtDlpMediaUnavailableError);

    const recovered = await getYouTubeMediaSource('formatfail1', {checkFormats: true});
    expect(recovered.canCopyOpus).toBe(true);
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('falls back to CLI execa when YT_DLP_WORKER=false', async () => {
    const venv = await makeFakeVenv();
    tempDirs.push(venv.root);
    process.env.YT_DLP_PATH = venv.ytDlpPath;
    process.env.YT_DLP_WORKER = 'false';
    process.env.PYTHONPATH = venv.libDir;
    execaMock.mockResolvedValue({
      stdout: JSON.stringify({
        url: 'https://cli.example/audio.webm',
        ext: 'webm',
        acodec: 'opus',
        http_headers: {'User-Agent': 'CliTest'},
      }),
    });

    const result = await getYouTubeMediaSource('abcdefghijk');
    expect(result.url).toBe('https://cli.example/audio.webm');
    expect(execaMock).toHaveBeenCalledOnce();
  });
});
