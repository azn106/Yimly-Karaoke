export const MIN_LYRIC_OFFSET_MS = -60000;
export const MAX_LYRIC_OFFSET_MS = 60000;

export function clampLyricOffsetMs(offsetMs: number): number {
  if (!Number.isFinite(offsetMs)) return 0;
  return Math.max(MIN_LYRIC_OFFSET_MS, Math.min(MAX_LYRIC_OFFSET_MS, Math.round(offsetMs)));
}

export function calculateCalibratedOffsetMs(targetTimestampSec: number, actualAudioPosSec: number): number {
  if (!Number.isFinite(targetTimestampSec) || !Number.isFinite(actualAudioPosSec)) return 0;
  return clampLyricOffsetMs((targetTimestampSec - actualAudioPosSec) * 1000);
}

export function formatCalibrationTimestamp(timeSec: number): string {
  const safeSec = Number.isFinite(timeSec) && timeSec >= 0 ? timeSec : 0;
  const mins = Math.floor(safeSec / 60);
  const secs = Math.floor(safeSec % 60);
  const cs = Math.floor((safeSec % 1) * 100);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

export function getCalibrationTargetTimeSec(
  line: { time: number; words?: Array<{ start: number }> },
  wordIdx?: number
): number {
  if (
    wordIdx !== undefined &&
    Array.isArray(line.words) &&
    wordIdx >= 0 &&
    wordIdx < line.words.length &&
    Number.isFinite(line.words[wordIdx]?.start)
  ) {
    return line.words[wordIdx].start;
  }
  return Number.isFinite(line.time) ? line.time : 0;
}
