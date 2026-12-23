import {spawn, type ChildProcessWithoutNullStreams} from 'child_process';
import {createInterface, type Interface as ReadlineInterface} from 'readline';
import debug from './debug.js';
import {elapsedMs, nowMs} from './timing.js';

const WORKER_STARTUP_TIMEOUT_MS = 15_000;
const WORKER_FAILURE_COOLDOWN_MS = 30_000;
const MAX_CONSECUTIVE_TIMEOUTS = 2;

export interface YtDlpWorkerExtractResult {
  readonly data: unknown;
  readonly workerExecMs?: number;
}

export interface YtDlpWorkerFailure extends Error {
  readonly stderr?: string;
  readonly isWorkerCrash?: boolean;
}

type WorkerResponseMessage = {
  readonly ready?: boolean;
  readonly version?: string | null;
  readonly id?: number;
  readonly ok?: boolean;
  readonly data?: unknown;
  readonly error?: string;
  readonly durationMs?: number;
};

type PendingRequest = {
  readonly resolve: (value: YtDlpWorkerExtractResult) => void;
  readonly reject: (reason?: unknown) => void;
  readonly timer: NodeJS.Timeout;
};

// Keep the worker script self-contained so it works identically under tsx, tsc dist/, and Docker.
const YT_DLP_WORKER_SCRIPT = String.raw`
import collections
import concurrent.futures
import json
import sys
import threading
import time

_rpc_out = sys.stdout
sys.stdout = sys.stderr

import yt_dlp

_stdout_lock = threading.Lock()
_pool_lock = threading.Lock()
_ydl_pool = collections.defaultdict(list)
_MAX_POOLED_PER_KEY = 4
_MAX_POOLED_KEYS = 8

_MEDIA_FIELDS = (
    'url',
    'protocol',
    'ext',
    'acodec',
    'vcodec',
    'http_headers',
    'available_at',
)

_TOP_LEVEL_FIELDS = (
    *_MEDIA_FIELDS,
    'is_live',
    'live_status',
    'title',
    'uploader',
    'artist',
    'duration',
    'webpage_url',
    'thumbnail',
)

_ENTRY_FIELDS = (
    'title',
    'uploader',
    'artist',
    'duration',
    'webpage_url',
    'url',
    'thumbnail',
    'is_live',
    'live_status',
)


def _write_message(payload):
    line = json.dumps(payload, ensure_ascii=False, separators=(',', ':'), default=str)
    with _stdout_lock:
        _rpc_out.write(line + '\n')
        _rpc_out.flush()


class _CapturingLogger:
    def __init__(self):
        self.errors = []

    def reset(self):
        self.errors.clear()

    def debug(self, msg):
        pass

    def info(self, msg):
        pass

    def warning(self, msg):
        pass

    def error(self, msg):
        if msg:
            self.errors.append(str(msg))


def _pick_fields(source, fields):
    if not isinstance(source, dict):
        return source
    return {key: source[key] for key in fields if key in source and source[key] is not None}


def _prune_info(info):
    if not isinstance(info, dict):
        return info

    result = _pick_fields(info, _TOP_LEVEL_FIELDS)

    requested_downloads = info.get('requested_downloads')
    if isinstance(requested_downloads, list) and requested_downloads:
        result['requested_downloads'] = [
            _pick_fields(item, _MEDIA_FIELDS)
            for item in requested_downloads
            if isinstance(item, dict)
        ]

    if 'entries' in info and info['entries'] is not None:
        raw_entries = info['entries']
        if not isinstance(raw_entries, list):
            raw_entries = list(raw_entries)
        result['entries'] = [
            _pick_fields(entry, _ENTRY_FIELDS) if isinstance(entry, dict) else entry
            for entry in raw_entries
        ]

    return result


def _create_ydl(args):
    try:
        _, _, _, ydl_opts = yt_dlp.parse_options(args)
    except SystemExit as exc:
        raise RuntimeError(f'yt-dlp option parsing failed (exit {exc.code})')

    logger = _CapturingLogger()
    ydl_opts['quiet'] = True
    ydl_opts['no_warnings'] = True
    ydl_opts['simulate'] = True
    ydl_opts['skip_download'] = True
    ydl_opts['dump_single_json'] = False
    ydl_opts['logger'] = logger
    return yt_dlp.YoutubeDL(ydl_opts), logger


def _checkout_ydl(args):
    use_pool = '--cookies' not in args
    key = tuple(args) if use_pool else None

    if key is not None:
        with _pool_lock:
            bucket = _ydl_pool.get(key)
            if bucket:
                return key, bucket.pop()

    return key, _create_ydl(args)


def _return_ydl(key, item, healthy):
    ydl, _ = item
    if not healthy or key is None:
        try:
            ydl.close()
        except Exception:
            pass
        return

    with _pool_lock:
        if key not in _ydl_pool and len(_ydl_pool) >= _MAX_POOLED_KEYS:
            oldest_key = next(iter(_ydl_pool))
            old_items = _ydl_pool.pop(oldest_key)
            for old_ydl, _ in old_items:
                try:
                    old_ydl.close()
                except Exception:
                    pass

        bucket = _ydl_pool[key]
        if len(bucket) < _MAX_POOLED_PER_KEY:
            bucket.append(item)
            return

    try:
        ydl.close()
    except Exception:
        pass


def _handle_request(request):
    req_id = request.get('id')
    url = request.get('url')
    args = request.get('args') or []
    started = time.monotonic()

    key = None
    item = None
    healthy = False
    try:
        key, item = _checkout_ydl(args)
        ydl, logger = item
        logger.reset()
        info = ydl.extract_info(url, download=False)
        sanitized = ydl.sanitize_info(info)
        pruned = _prune_info(sanitized)
        healthy = True
        duration_ms = int(round((time.monotonic() - started) * 1000))
        _write_message({
            'id': req_id,
            'ok': True,
            'data': pruned,
            'durationMs': duration_ms,
        })
    except Exception as exc:
        error_lines = item[1].errors if item is not None else []
        detail = '\n'.join(error_lines).strip() if error_lines else str(exc)
        if not detail:
            detail = repr(exc)
        duration_ms = int(round((time.monotonic() - started) * 1000))
        _write_message({
            'id': req_id,
            'ok': False,
            'error': detail,
            'durationMs': duration_ms,
        })
    finally:
        if item is not None:
            _return_ydl(key, item, healthy)


def main():
    version = getattr(getattr(yt_dlp, 'version', None), '__version__', None)
    _write_message({'ready': True, 'version': version})
    executor = concurrent.futures.ThreadPoolExecutor(max_workers=4)
    try:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            try:
                request = json.loads(line)
            except Exception as exc:
                _write_message({'id': None, 'ok': False, 'error': f'Invalid worker request JSON: {exc}'})
                continue
            if request.get('shutdown'):
                break
            executor.submit(_handle_request, request)
    finally:
        executor.shutdown(wait=False)
        with _pool_lock:
            for items in _ydl_pool.values():
                for ydl, _ in items:
                    try:
                        ydl.close()
                    except Exception:
                        pass
            _ydl_pool.clear()


if __name__ == '__main__':
    main()
`;

const createWorkerFailure = (message: string, options: {stderr?: string; isWorkerCrash?: boolean} = {}): YtDlpWorkerFailure => {
  const error = new Error(message) as YtDlpWorkerFailure & {stderr?: string; isWorkerCrash?: boolean};
  error.stderr = options.stderr ?? message;
  error.isWorkerCrash = options.isWorkerCrash ?? false;
  return error;
};

export const isYtDlpWorkerEnabled = (): boolean => {
  const configured = process.env.YT_DLP_WORKER?.trim().toLowerCase();
  if (configured === 'false' || configured === '0' || configured === 'off') {
    return false;
  }

  if (configured === 'true' || configured === '1' || configured === 'on') {
    return true;
  }

  // Keep unit tests that mock execa deterministic unless a test explicitly enables the worker.
  return process.env.VITEST !== 'true';
};

class YtDlpWorkerClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private readline: ReadlineInterface | null = null;
  private pythonExecutable: string | null = null;
  private startPromise: Promise<boolean> | null = null;
  private nextRequestId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private recentStderr: string[] = [];
  private cooldownUntil = 0;
  private consecutiveTimeouts = 0;
  private version: string | null = null;
  private exitHookRegistered = false;

  async warm(resolvePythonExecutable: () => Promise<string | null>): Promise<{started: boolean; version: string | null}> {
    if (!isYtDlpWorkerEnabled()) {
      return {started: false, version: null};
    }

    const pythonExecutable = await resolvePythonExecutable();
    if (!pythonExecutable) {
      return {started: false, version: null};
    }

    const started = await this.ensureStarted(pythonExecutable);
    return {started, version: this.version};
  }

  async extract(
    resolvePythonExecutable: () => Promise<string | null>,
    args: string[],
    url: string,
    timeoutMs: number,
  ): Promise<YtDlpWorkerExtractResult | null> {
    if (!isYtDlpWorkerEnabled()) {
      return null;
    }

    if (Date.now() < this.cooldownUntil) {
      return null;
    }

    const pythonExecutable = await resolvePythonExecutable();
    if (!pythonExecutable) {
      return null;
    }

    const started = await this.ensureStarted(pythonExecutable);
    if (!started || !this.child || this.child.killed || !this.child.stdin.writable) {
      return null;
    }

    const id = this.nextRequestId++;
    const payload = JSON.stringify({id, args, url});

    return new Promise<YtDlpWorkerExtractResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.consecutiveTimeouts++;
        if (this.consecutiveTimeouts >= MAX_CONSECUTIVE_TIMEOUTS) {
          debug('Restarting yt-dlp worker after %d consecutive timeouts', this.consecutiveTimeouts);
          this.shutdown();
        }

        reject(createWorkerFailure(`Command timed out after ${timeoutMs} milliseconds`, {
          stderr: `Command timed out after ${timeoutMs} milliseconds`,
        }));
      }, timeoutMs);
      timer.unref();

      this.pending.set(id, {resolve, reject, timer});

      try {
        this.child!.stdin.write(`${payload}\n`, error => {
          if (!error) {
            return;
          }

          const pending = this.pending.get(id);
          if (!pending) {
            return;
          }

          clearTimeout(pending.timer);
          this.pending.delete(id);
          this.shutdown();
          reject(createWorkerFailure(error.message, {isWorkerCrash: true}));
        });
      } catch (error: unknown) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.shutdown();
        const message = error instanceof Error ? error.message : String(error);
        reject(createWorkerFailure(message, {isWorkerCrash: true}));
      }
    });
  }

  shutdown(): void {
    const {child, readline} = this;
    this.child = null;
    this.readline = null;
    this.pythonExecutable = null;
    this.startPromise = null;
    this.version = null;
    this.consecutiveTimeouts = 0;

    if (readline) {
      readline.removeAllListeners();
      readline.close();
    }

    if (child) {
      child.removeAllListeners();
      child.stderr.removeAllListeners();
      child.stdout.removeAllListeners();
      child.stdin.removeAllListeners();
      try {
        if (child.stdin.writable) {
          child.stdin.end(`${JSON.stringify({shutdown: true})}\n`);
        }
      } catch {
        // Ignore write failures while shutting down.
      }

      if (!child.killed) {
        child.kill('SIGTERM');
      }
    }

    this.rejectAllPending(createWorkerFailure('yt-dlp worker stopped', {isWorkerCrash: true}));
  }

  resetForTesting(): void {
    this.shutdown();
    this.cooldownUntil = 0;
    this.recentStderr = [];
  }

  private registerExitHook(): void {
    if (this.exitHookRegistered) {
      return;
    }

    this.exitHookRegistered = true;
    process.once('exit', () => {
      this.shutdown();
    });
  }

  private async ensureStarted(pythonExecutable: string): Promise<boolean> {
    if (this.child && !this.child.killed && this.pythonExecutable === pythonExecutable) {
      return true;
    }

    if (this.pythonExecutable && this.pythonExecutable !== pythonExecutable) {
      this.shutdown();
    }

    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = this.spawnWorker(pythonExecutable).finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async spawnWorker(pythonExecutable: string): Promise<boolean> {
    this.registerExitHook();
    this.recentStderr = [];
    const startedAt = nowMs();

    return new Promise<boolean>(resolve => {
      let settled = false;
      const finishStartup = (started: boolean) => {
        if (settled) {
          return;
        }

        settled = true;
        clearTimeout(startupTimer);
        if (!started) {
          this.cooldownUntil = Date.now() + WORKER_FAILURE_COOLDOWN_MS;
          this.shutdown();
        }

        resolve(started);
      };

      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(pythonExecutable, ['-u', '-c', YT_DLP_WORKER_SCRIPT], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (error: unknown) {
        debug('Could not spawn yt-dlp Python worker: %O', error);
        finishStartup(false);
        return;
      }

      this.child = child;
      this.pythonExecutable = pythonExecutable;
      child.unref();

      const startupTimer = setTimeout(() => {
        debug('Timed out starting yt-dlp Python worker after %dms', WORKER_STARTUP_TIMEOUT_MS);
        finishStartup(false);
      }, WORKER_STARTUP_TIMEOUT_MS);
      startupTimer.unref();

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        const trimmed = chunk.trim();
        if (trimmed) {
          this.recentStderr.push(trimmed);
          if (this.recentStderr.length > 20) {
            this.recentStderr.shift();
          }

          debug('yt-dlp worker stderr: %s', trimmed);
        }
      });

      const readline = createInterface({input: child.stdout, crlfDelay: Infinity});
      this.readline = readline;

      readline.on('line', line => {
        if (!line.trim()) {
          return;
        }

        let message: WorkerResponseMessage;
        try {
          message = JSON.parse(line) as WorkerResponseMessage;
        } catch {
          debug('Ignoring non-JSON line from yt-dlp worker: %s', line.slice(0, 200));
          return;
        }

        if (message.ready) {
          this.version = typeof message.version === 'string' ? message.version : null;
          this.cooldownUntil = 0;
          debug('Started warm yt-dlp Python worker (version=%s) in %dms', this.version ?? 'unknown', elapsedMs(startedAt));
          finishStartup(true);
          return;
        }

        if (typeof message.id !== 'number') {
          return;
        }

        const pending = this.pending.get(message.id);
        if (!pending) {
          return;
        }

        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        this.consecutiveTimeouts = 0;

        if (message.ok) {
          pending.resolve({
            data: message.data,
            workerExecMs: typeof message.durationMs === 'number' ? message.durationMs : undefined,
          });
          return;
        }

        const errorDetail = message.error ?? 'Unknown yt-dlp error';
        pending.reject(createWorkerFailure(errorDetail, {stderr: errorDetail}));
      });

      const handleProcessTermination = (reason: string) => {
        if (this.child !== child) {
          return;
        }

        const stderrTail = this.recentStderr.slice(-3).join('\n');
        const detail = stderrTail ? `${reason}: ${stderrTail}` : reason;
        debug('yt-dlp Python worker exited (%s)', detail);

        if (!settled) {
          finishStartup(false);
          return;
        }

        this.child = null;
        this.readline?.removeAllListeners();
        this.readline?.close();
        this.readline = null;
        this.pythonExecutable = null;
        this.version = null;
        this.rejectAllPending(createWorkerFailure(detail, {isWorkerCrash: true}));
      };

      child.once('error', error => {
        handleProcessTermination(`spawn error (${error.message})`);
      });

      child.once('exit', (code, signal) => {
        handleProcessTermination(`exit code=${code ?? 'null'} signal=${signal ?? 'null'}`);
      });
    });
  }

  private rejectAllPending(error: YtDlpWorkerFailure): void {
    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(error);
    }
  }
}

const sharedWorker = new YtDlpWorkerClient();

export const extractWithYtDlpWorker = async (
  resolvePythonExecutable: () => Promise<string | null>,
  args: string[],
  url: string,
  timeoutMs: number,
): Promise<YtDlpWorkerExtractResult | null> => sharedWorker.extract(resolvePythonExecutable, args, url, timeoutMs);

export const warmYtDlpWorker = async (
  resolvePythonExecutable: () => Promise<string | null>,
): Promise<{started: boolean; version: string | null}> => sharedWorker.warm(resolvePythonExecutable);

export const shutdownYtDlpWorker = (): void => {
  sharedWorker.shutdown();
};

export const resetYtDlpWorkerForTesting = (): void => {
  sharedWorker.resetForTesting();
};
