export const MIN_LYRIC_OFFSET_MS = -60000;
export const MAX_LYRIC_OFFSET_MS = 60000;

export interface CalibrationWord {
  text: string;
  start: number;
}

export interface CalibrationLine {
  time: number;
  text: string;
  words?: CalibrationWord[];
}

export function clampLyricOffsetMs(offsetMs: number): number {
  if (!Number.isFinite(offsetMs)) return 0;
  return Math.max(MIN_LYRIC_OFFSET_MS, Math.min(MAX_LYRIC_OFFSET_MS, Math.round(offsetMs)));
}

/**
 * Computes the global lyric offset (in milliseconds) needed so that when
 * the audio is at `actualAudioPositionSec`, the lyric timeline evaluates:
 *   adjustedTime = actualAudioPositionSec + (offsetMs / 1000) === targetTimestampSec
 *
 * - Positive offset advances early-displaying late lyrics (audio is ahead of lyrics).
 * - Negative offset delays early lyrics (audio is behind lyrics).
 */
export function calculateCalibratedOffsetMs(
  targetTimestampSec: number,
  actualAudioPositionSec: number
): number {
  if (!Number.isFinite(targetTimestampSec) || !Number.isFinite(actualAudioPositionSec)) {
    return 0;
  }
  const requiredOffsetMs = (targetTimestampSec - actualAudioPositionSec) * 1000;
  return clampLyricOffsetMs(requiredOffsetMs);
}

export function getCalibrationTargetTimeSec(
  line: CalibrationLine,
  wordIndex?: number
): number {
  if (
    typeof wordIndex === 'number' &&
    line.words &&
    wordIndex >= 0 &&
    wordIndex < line.words.length &&
    typeof line.words[wordIndex].start === 'number' &&
    Number.isFinite(line.words[wordIndex].start)
  ) {
    return line.words[wordIndex].start;
  }
  return Number.isFinite(line.time) ? line.time : 0;
}

export function formatCalibrationTimestamp(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00.00';
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, '0')}:${secs.toFixed(2).padStart(5, '0')}`;
}
