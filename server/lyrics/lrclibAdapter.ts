import { fetchLrclibDetailed, SongLyricsQuery } from '../lib/lyrics.js';
import { RawLyricResult, FetchLyricOptions, parseLrc, RawLyricLine } from './types.js';

/**
 * Adapter that connects LRCLIB to the unified RawLyricResult interface.
 * LRCLIB provides standard line-synced LRC only (never word-synced eLRC).
 */
export async function fetchLrclibLyrics(
  title: string,
  artist: string,
  options?: FetchLyricOptions
): Promise<RawLyricResult> {
  const log = options?.onLog || (() => {});
  log(`[LRCLIB] Querying line-synced LRC lyrics for "${title}" by "${artist}"...`);

  try {
    const query: SongLyricsQuery = {
      title,
      artist,
      album: options?.album,
      duration: options?.duration,
    };

    const res = await fetchLrclibDetailed(query, {
      requireSynced: true,
      onLog: log,
    });

    if (res.synced) {
      const parsed = parseLrc(res.synced);
      const lines: RawLyricLine[] = parsed.lines.map(l => ({
        startMs: l.timestampMs,
        durationMs: 0,
        words: l.enhancedWords || [],
        text: l.text,
      }));

      if (lines.length > 0) {
        log(
          `[LRCLIB] Synced LRC found via ${res.matchedBy || 'lrclib'} ("${res.trackName || title}" by "${res.artistName || artist}", ${lines.length} lines).`
        );
        return {
          success: true,
          source: 'lrclib',
          format: 'LRC',
          trackTitle: res.trackName || title,
          trackArtist: res.artistName || artist,
          trackId: res.id,
          lrc: res.synced,
          elrc: undefined,
          lines,
        };
      }
    }

    return {
      success: false,
      source: 'lrclib',
      format: 'LRC',
      error: res.error || 'No matching synced LRC lyrics found on LRCLIB',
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
