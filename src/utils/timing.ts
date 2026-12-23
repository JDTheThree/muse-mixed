import createDebug from 'debug';
import {performance} from 'perf_hooks';

const timingDebug = createDebug('muse:timing');

export const nowMs = (): number => performance.now();

export const elapsedMs = (startMs: number): number => Math.max(0, Math.round(performance.now() - startMs));

export const isPlaybackTimingConsoleEnabled = (): boolean => process.env.PLAYBACK_TIMING_LOGS === 'true';

export const logPlaybackTiming = (
  scope: string,
  fields: Record<string, string | number | boolean | undefined>,
): void => {
  const showInConsole = isPlaybackTimingConsoleEnabled();
  if (!showInConsole && !timingDebug.enabled) {
    return;
  }

  const formattedFields = Object.entries(fields)
    .filter((entry): entry is [string, string | number | boolean] => entry[1] !== undefined)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(' ');

  const message = `[timing] ${scope}${formattedFields ? ` ${formattedFields}` : ''}`;

  if (showInConsole) {
    console.log(message);
    return;
  }

  timingDebug(message);
};
