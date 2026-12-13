import { fetchLyrics, SongLyricsQuery } from '../lib/lyrics.js';
import { RawLyricResult, FetchLyricOptions, parseLrc, RawLyricLine } from './types.js';

/**
 * Adapter that connects LRCLIB to the unified RawLyricResult interface.
 */
export async function fetchLrclibLyrics(
  title: string,
  artist: string,
  options?: FetchLyricOptions
): Promise<RawLyricResult> {
  const log = options?.onLog || (() => {});
  log(`[LRCLIB] Querying synced & plain lyrics for "${title}" by "${artist}"...`);

  try {
    const query: SongLyricsQuery = {
      title,
      artist,
      album: options?.album,
      duration: options?.duration,
    };

    const res = await fetchLyrics(query, ['lrclib']);
    if (res && (res.synced || res.plain)) {
      log(`[LRCLIB] Lyrics found successfully.`);
      const lrcContent = res.synced || res.plain || '';
      const parsed = parseLrc(lrcContent);
      const lines: RawLyricLine[] = parsed.lines.map(l => ({
        startMs: l.timestampMs,
        durationMs: 0,
        words: l.enhancedWords || [],
        text: l.text,
      }));

      return {
        success: true,
        source: 'lrclib',
        format: 'LRC',
        trackTitle: title,
        trackArtist: artist,
        lrc: res.synced || undefined,
        elrc: undefined,
        lines: lines.length > 0 ? lines : undefined,
      };
    }

    return {
      success: false,
      source: 'lrclib',
      format: 'LRC',
      error: 'No matching lyrics found on LRCLIB',
    };
  } catch (err: any) {
    log(`[LRCLIB] Error: ${err.message}`);
    return {
      success: false,
      source: 'lrclib',
      format: 'LRC',
      error: err.message || 'Unknown LRCLIB error',
    };
  }
}
