/**
 * Lyrics providers used to enrich downloaded audio files.
 * Ported directly from the official Downtify reference implementation:
 * https://github.com/henriquesebastiao/downtify (downtify/lyrics.py)
 * 
 * Supports lrclib (https://lrclib.net) with plain and time-synced (.lrc) lyrics.
 * Legacy identifiers (genius, musixmatch, azlyrics) are accepted for compatibility.
 */

import fs from 'fs';
import path from 'path';
import {
  calculateMatchScore,
  cleanTitle,
  isSubstantiveLrc,
  normalizeText,
  stripTitleNoise,
} from '../lyrics/types.js';

export const LRCLIB_BASE = 'https://lrclib.net/api';
export const USER_AGENT = 'Downtify (https://github.com/henriquesebastiao/downtify)';
export const SUPPORTED_PROVIDERS = new Set(['lrclib']);
export const ALL_LYRICS_PROVIDERS = ['lrclib', 'genius', 'musixmatch', 'azlyrics'] as const;

export interface Lyrics {
  plain: string | null;
  synced: string | null;
}

export interface SongLyricsQuery {
  title: string;
  artists?: string[] | string;
  artist?: string;
  album?: string;
  duration?: number;
}

export function hasAnyLyrics(lyrics?: Lyrics | null): boolean {
  return Boolean(lyrics && (lyrics.plain || lyrics.synced));
}

/**
 * Filter lyrics providers based on the download_lyrics toggle and provider list.
 * Matches Downtify's _effective_lyrics_providers logic.
 */
export function computeEffectiveLyricsProviders(
  downloadLyrics: boolean,
  lyricsProviders: string[] = ['lrclib']
): string[] {
  if (!downloadLyrics) {
    return [];
  }
  return lyricsProviders.filter((p) => typeof p === 'string' && p.trim().length > 0);
}

/**
 * Checks if a string contains valid parseable lyrics or timestamps.
 * Returns true if the content has at least one valid timestamp line or parseable lyric lines.
 */
export function isLrcContentValid(content: string): boolean {
  if (!content || typeof content !== 'string') return false;
  const trimmed = content.trim();
  if (trimmed.length === 0) return false;

  const lines = trimmed.split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    // Skip file metadata tags like [by:xyz], [offset:0], [re:xyz], [ti:xyz], [ar:xyz], [al:xyz], [au:xyz], [length:xyz]
    if (/^\[(by|re|ti|ar|al|au|length|offset|tool|ve|kana):/i.test(line)) {
      continue;
    }
    // Check for timestamp tag [mm:ss.xx] or word timestamp <mm:ss.xx>
    if (/\[\d{1,2}:\d{2}(?:\.\d{1,3})?\]/.test(line) || /<\d{1,2}:\d{2}(?:\.\d{1,3})?>/.test(line)) {
      return true;
    }
  }

  // Fallback: Check if there's any non-tag text line
  const nonTagLines = lines.filter(l => {
    const t = l.trim();
    return t.length > 0 && !t.startsWith('[') && !t.startsWith('#');
  });
  return nonTagLines.length > 0;
}

/**
 * Removes timestamp tags from synced LRC lyrics to produce clean plain lyrics text.
 * Matches Downtify's _strip_lrc_timestamps logic.
 */
export function stripLrcTimestamps(synced: string): string {
  if (!synced) return '';
  const cleaned = synced.replace(/\[\d{1,2}:\d{2}(?:\.\d{1,3})?\]/g, '');
  return cleaned
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

const VARIANT_QUALIFIER_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'live', regex: /\b(live|unplugged|acoustic session)\b/i },
  { label: 'acoustic', regex: /\bacoustic\b/i },
  { label: 'remix', regex: /\b(remix|rework|vip|club mix|radio mix|dub mix)\b/i },
  { label: 'karaoke', regex: /\bkaraoke\b/i },
  { label: 'cover', regex: /\bcover\b/i },
  { label: 'tribute', regex: /\btribute\b/i },
  { label: 'instrumental', regex: /\binstrumental\b/i },
  { label: 'sped up', regex: /\b(sped up|speed up|nightcore)\b/i },
  { label: 'slowed', regex: /\b(slowed|reverb)\b/i },
  { label: 'demo', regex: /\bdemo\b/i },
  { label: 'mashup', regex: /\bmashup\b/i },
];

export interface LrclibDetailedResult {
  plain: string | null;
  synced: string | null;
  id?: number;
  trackName?: string;
  artistName?: string;
  albumName?: string;
  durationSec?: number;
  matchedBy?: 'exact_get' | 'relaxed_get' | 'search';
  rejections: string[];
  error?: string;
}

interface EvaluatedLrclibCandidate {
  id?: number;
  trackName: string;
  artistName: string;
  albumName?: string;
  durationSec?: number;
  plain: string | null;
  synced: string | null;
  rankScore: number;
  baseScore: number;
  exactTitle: boolean;
  exactArtist: boolean;
}

function extractPrimaryArtist(song: SongLyricsQuery): string {
  if (Array.isArray(song.artists) && song.artists.length > 0) {
    return String(song.artists[0] || '').trim();
  }
  const raw = typeof song.artists === 'string' && song.artists ? song.artists : (song.artist || '');
  return raw.split(/[,/;&、]|feat\.|ft\.|featuring/i)[0].trim();
}

function extractFullArtistQuery(song: SongLyricsQuery): string {
  if (Array.isArray(song.artists) && song.artists.length > 0) {
    return song.artists.map(a => String(a || '').trim()).filter(Boolean).join(', ');
  }
  if (typeof song.artists === 'string' && song.artists.trim()) {
    return song.artists.trim();
  }
  return (song.artist || '').trim();
}

function findUnrequestedVariantQualifier(
  queryTitle: string,
  candTitle: string,
  candArtist: string,
  candAlbum?: string
): string | null {
  const qNorm = normalizeText(queryTitle);
  const candText = `${normalizeText(candTitle)} ${normalizeText(candArtist)}`;
  const albumNorm = normalizeText(candAlbum || '');

  for (const { label, regex } of VARIANT_QUALIFIER_PATTERNS) {
    const inQuery = regex.test(qNorm);
    if (inQuery) continue;

    if (regex.test(candText)) {
      return label;
    }
    // Check album specifically for live/karaoke/tribute/cover recordings
    if ((label === 'live' || label === 'karaoke' || label === 'tribute' || label === 'cover') && regex.test(albumNorm)) {
      return label;
    }
  }
  return null;
}

function evaluateLrclibCandidate(
  record: any,
  queryTitle: string,
  queryArtist: string,
  queryAlbum: string | undefined,
  queryDuration: number | undefined,
  requireSynced: boolean
): { candidate?: EvaluatedLrclibCandidate; rejection?: string } {
  if (!record || typeof record !== 'object') {
    return { rejection: 'Empty candidate record' };
  }

  const candTitle = String(record.trackName || record.name || '').trim();
  const candArtist = String(record.artistName || '').trim();
  const candAlbum = typeof record.albumName === 'string' ? record.albumName.trim() : undefined;
  const candDuration =
    typeof record.duration === 'number' && Number.isFinite(record.duration) && record.duration > 0
      ? record.duration
      : Number(record.duration) > 0
        ? Number(record.duration)
        : undefined;
  const label = `"${candTitle || '?'}" by "${candArtist || '?'}"${candDuration ? ` (${Math.round(candDuration)}s)` : ''}`;

  if (record.instrumental === true) {
    return { rejection: `${label}: Track marked as instrumental` };
  }

  if (!candTitle || !candArtist) {
    return { rejection: `${label}: Missing trackName or artistName` };
  }

  let synced = typeof record.syncedLyrics === 'string' ? record.syncedLyrics.trim() || null : null;
  const plain = typeof record.plainLyrics === 'string' ? record.plainLyrics.trim() || null : null;

  if (synced && (!isLrcContentValid(synced) || !isSubstantiveLrc(synced))) {
    synced = null;
  }

  if (requireSynced && !synced) {
    return {
      rejection: plain
        ? `${label}: Plain lyrics only (no valid substantive syncedLyrics)`
        : `${label}: No valid syncedLyrics`,
    };
  }

  if (!synced && !plain) {
    return { rejection: `${label}: Empty plainLyrics and syncedLyrics` };
  }

  const variant = findUnrequestedVariantQualifier(queryTitle, candTitle, candArtist, candAlbum);
  if (variant) {
    return { rejection: `${label}: Unrequested version qualifier "${variant}"` };
  }

  const match = calculateMatchScore(
    queryTitle,
    queryArtist,
    candTitle,
    candArtist,
    queryDuration,
    candDuration
  );

  if (!match.durationPassed || !match.isValid) {
    return { rejection: `${label}: ${match.reason}` };
  }

  if (match.score < 60 || match.titleScore < 60 || match.artistScore < 50) {
    return {
      rejection: `${label}: Metadata score below LRCLIB threshold (overall=${match.score}, title=${match.titleScore}%, artist=${match.artistScore}%)`,
    };
  }

  const qTitleNorm = normalizeText(queryTitle);
  const cTitleNorm = normalizeText(candTitle);
  const qArtistNorm = normalizeText(queryArtist);
  const cArtistNorm = normalizeText(candArtist);

  const exactTitle = Boolean(qTitleNorm && cTitleNorm && qTitleNorm === cTitleNorm);
  const exactArtist = Boolean(qArtistNorm && cArtistNorm && qArtistNorm === cArtistNorm);

  let rankScore = match.score;
  if (exactTitle) {
    rankScore += 12;
  } else if (cleanTitle(candTitle) === cleanTitle(queryTitle)) {
    rankScore += 6;
  }

  if (exactArtist) {
    rankScore += 10;
  }

  if (synced) {
    rankScore += 5;
  }

  if (queryAlbum && candAlbum) {
    const qAlb = cleanTitle(queryAlbum);
    const cAlb = cleanTitle(candAlbum);
    if (qAlb && cAlb && qAlb === cAlb) {
      rankScore += 6;
    }
  }

  if (queryDuration && candDuration) {
    const diff = Math.abs(queryDuration - candDuration);
    rankScore += Math.max(0, 8 - diff * 2);
  }

  // Slight preference for clean studio entries without extra bracket/slash noise
  if (!exactTitle && /[\[\(]/.test(candTitle) && !/[\[\(]/.test(queryTitle)) {
    rankScore -= 5;
  }
  if (!exactArtist && /\//.test(candArtist) && !/\//.test(queryArtist)) {
    rankScore -= 4;
  }

  return {
    candidate: {
      id: typeof record.id === 'number' ? record.id : undefined,
      trackName: candTitle,
      artistName: candArtist,
      albumName: candAlbum,
      durationSec: candDuration,
      plain,
      synced,
      rankScore,
      baseScore: match.score,
      exactTitle,
      exactArtist,
    },
  };
}

/**
 * Detailed LRCLIB lookup with strict validation, candidate ranking, ambiguity rejection,
 * and rejection diagnostics.
 */
export async function fetchLrclibDetailed(
  song: SongLyricsQuery,
  options?: {
    requireSynced?: boolean;
    onLog?: (msg: string) => void;
  }
): Promise<LrclibDetailedResult> {
  const requireSynced = options?.requireSynced === true;
  const log = options?.onLog || (() => {});
  const rejections: string[] = [];

  const primaryArtist = extractPrimaryArtist(song);
  const fullArtist = extractFullArtistQuery(song) || primaryArtist;
  const rawTitle = (song.title || '').trim();
  const cleanQueryTitle = stripTitleNoise(rawTitle) || rawTitle;
  const queryDuration = song.duration && Number(song.duration) > 0 ? Number(song.duration) : undefined;
  const queryAlbum =
    song.album &&
    song.album.trim() &&
    !song.album.toLowerCase().includes('unknown') &&
    !song.album.toLowerCase().includes('single')
      ? song.album.trim()
      : undefined;

  if (!rawTitle || !primaryArtist) {
    return {
      plain: null,
      synced: null,
      rejections: ['Missing title or artist'],
      error: 'Missing title or artist for LRCLIB lookup',
    };
  }

  // 1. Exact /get with track_name, artist_name, optional album & duration
  try {
    const params = new URLSearchParams();
    params.set('track_name', cleanQueryTitle);
    params.set('artist_name', primaryArtist);
    if (queryAlbum) params.set('album_name', queryAlbum);
    if (queryDuration) params.set('duration', String(Math.round(queryDuration)));

    const url = `${LRCLIB_BASE}/get?${params.toString()}`;
    const response = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(10000),
    });

    if (response.status === 200) {
      const data = await response.json();
      const evaluated = evaluateLrclibCandidate(data, rawTitle, fullArtist, queryAlbum, queryDuration, requireSynced);
      if (evaluated.candidate) {
        return {
          plain: evaluated.candidate.plain,
          synced: evaluated.candidate.synced,
          id: evaluated.candidate.id,
          trackName: evaluated.candidate.trackName,
          artistName: evaluated.candidate.artistName,
          albumName: evaluated.candidate.albumName,
          durationSec: evaluated.candidate.durationSec,
          matchedBy: 'exact_get',
          rejections,
        };
      }
      if (evaluated.rejection) {
        rejections.push(`exact /get rejected: ${evaluated.rejection}`);
        log(`[LRCLIB] Rejected exact /get candidate: ${evaluated.rejection}`);
      }
    }
  } catch (err: any) {
    const msg = err?.message || String(err);
    rejections.push(`exact /get error: ${msg}`);
    log(`[LRCLIB] Exact /get query failed for "${rawTitle}" by "${primaryArtist}": ${msg}`);
  }

  // 2. Relaxed /get without album/duration ONLY still validates against queryDuration & metadata!
  if (queryAlbum || queryDuration) {
    try {
      const params = new URLSearchParams();
      params.set('track_name', cleanQueryTitle);
      params.set('artist_name', primaryArtist);

      const url = `${LRCLIB_BASE}/get?${params.toString()}`;
      const response = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(8000),
      });

      if (response.status === 200) {
        const data = await response.json();
        const evaluated = evaluateLrclibCandidate(data, rawTitle, fullArtist, queryAlbum, queryDuration, requireSynced);
        if (evaluated.candidate) {
          return {
            plain: evaluated.candidate.plain,
            synced: evaluated.candidate.synced,
            id: evaluated.candidate.id,
            trackName: evaluated.candidate.trackName,
            artistName: evaluated.candidate.artistName,
            albumName: evaluated.candidate.albumName,
            durationSec: evaluated.candidate.durationSec,
            matchedBy: 'relaxed_get',
            rejections,
          };
        }
        if (evaluated.rejection) {
          rejections.push(`relaxed /get rejected: ${evaluated.rejection}`);
          log(`[LRCLIB] Rejected relaxed /get candidate: ${evaluated.rejection}`);
        }
      }
    } catch (err: any) {
      const msg = err?.message || String(err);
      rejections.push(`relaxed /get error: ${msg}`);
      log(`[LRCLIB] Relaxed /get query failed: ${msg}`);
    }
  }

  // 3. Fallback: /search endpoint with structured + query variants, full scoring, and ambiguity check
  const searchUrls: string[] = [];
  const structuredParams = new URLSearchParams();
  structuredParams.set('track_name', cleanQueryTitle);
  structuredParams.set('artist_name', primaryArtist);
  searchUrls.push(`${LRCLIB_BASE}/search?${structuredParams.toString()}`);

  const freeformParams = new URLSearchParams();
  freeformParams.set('q', `${primaryArtist} ${cleanQueryTitle}`.trim());
  searchUrls.push(`${LRCLIB_BASE}/search?${freeformParams.toString()}`);

  const validMap = new Map<string, EvaluatedLrclibCandidate>();

  for (let sIdx = 0; sIdx < searchUrls.length; sIdx++) {
    // Only run freeform /search if structured /search yielded no valid candidate
    if (sIdx > 0 && validMap.size > 0) {
      break;
    }

    try {
      const searchRes = await fetch(searchUrls[sIdx], {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(8000),
      });

      if (searchRes.status !== 200) {
        rejections.push(`search[${sIdx}] HTTP ${searchRes.status}`);
        continue;
      }

      const results = await searchRes.json();
      if (!Array.isArray(results) || results.length === 0) {
        continue;
      }

      for (const rec of results) {
        const evaluated = evaluateLrclibCandidate(rec, rawTitle, fullArtist, queryAlbum, queryDuration, requireSynced);
        if (evaluated.candidate) {
          const c = evaluated.candidate;
          const key = c.id !== undefined ? `id:${c.id}` : `${c.trackName}|${c.artistName}|${c.durationSec || 0}`;
          const existing = validMap.get(key);
          if (!existing || c.rankScore > existing.rankScore) {
            validMap.set(key, c);
          }
        } else if (evaluated.rejection) {
          rejections.push(evaluated.rejection);
        }
      }
    } catch (searchErr: any) {
      const msg = searchErr?.message || String(searchErr);
      rejections.push(`search[${sIdx}] error: ${msg}`);
      log(`[LRCLIB] Search query failed: ${msg}`);
    }
  }

  const ranked = Array.from(validMap.values()).sort((a, b) => b.rankScore - a.rankScore);
  if (ranked.length === 0) {
    if (rejections.length > 0) {
      log(`[LRCLIB] All candidates rejected (${rejections.slice(0, 5).join('; ')})`);
    }
    return {
      plain: null,
      synced: null,
      rejections,
      error: rejections[0] || 'No matching lyrics found on LRCLIB',
    };
  }

  // Reject genuine ambiguity when no duration hint was supplied and top tied candidates
  // represent clearly different recording lengths (> 15s apart) with equal rank.
  if (!queryDuration && ranked.length >= 2) {
    const top = ranked[0];
    const runnerUp = ranked[1];
    if (
      top.rankScore - runnerUp.rankScore <= 2 &&
      top.durationSec &&
      runnerUp.durationSec &&
      Math.abs(top.durationSec - runnerUp.durationSec) > 15
    ) {
      const reason = `Ambiguous LRCLIB candidates without duration hint: "${top.trackName}" (${Math.round(top.durationSec)}s) vs "${runnerUp.trackName}" (${Math.round(runnerUp.durationSec)}s)`;
      rejections.push(reason);
      log(`[LRCLIB] ${reason}`);
      return {
        plain: null,
        synced: null,
        rejections,
        error: reason,
      };
    }
  }

  const winner = ranked[0];
  return {
    plain: winner.plain,
    synced: winner.synced,
    id: winner.id,
    trackName: winner.trackName,
    artistName: winner.artistName,
    albumName: winner.albumName,
    durationSec: winner.durationSec,
    matchedBy: 'search',
    rejections,
  };
}

/**
 * Fetch lyrics from LRCLIB using exact match (/get) with validated search fallback.
 */
async function fetchLrclib(song: SongLyricsQuery): Promise<Lyrics | null> {
  const res = await fetchLrclibDetailed(song, { requireSynced: false });
  if (res.plain || res.synced) {
    return { plain: res.plain, synced: res.synced };
  }
  return null;
}

const PROVIDER_FNS: Record<string, (song: SongLyricsQuery) => Promise<Lyrics | null>> = {
  lrclib: fetchLrclib,
};

/**
 * Main fetch function matching Downtify's `lyrics.fetch(song, providers)`:
 * Tries each configured provider in order and returns the first successful match.
 */
export async function fetchLyrics(
  song: SongLyricsQuery,
  providers: string[] = ['lrclib']
): Promise<Lyrics | null> {
  for (const name of providers) {
    if (!SUPPORTED_PROVIDERS.has(name)) {
      // Legacy UI stubs (genius, musixmatch, azlyrics) are skipped
      continue;
    }
    try {
      const providerFn = PROVIDER_FNS[name];
      if (providerFn) {
        const result = await providerFn(song);
        if (result && hasAnyLyrics(result)) {
          return result;
        }
      }
    } catch (err) {
      console.warn(`Lyrics provider "${name}" failed:`, err);
      continue;
    }
  }
  return null;
}

/**
 * Embeds lyrics and writes .lrc sidecar file next to the audio file.
 * Matches Downtify's `embed_lyrics` in downtify/downloader.py.
 */
export function saveLrcSidecar(audioFilePath: string, syncedLyrics: string): boolean {
  if (!syncedLyrics || !syncedLyrics.trim()) {
    return false;
  }

  try {
    const ext = path.extname(audioFilePath);
    const sidecarPath = ext ? audioFilePath.slice(0, -ext.length) + '.lrc' : `${audioFilePath}.lrc`;
    const targetDir = path.dirname(sidecarPath);

    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    fs.writeFileSync(sidecarPath, syncedLyrics.trim() + '\n', 'utf-8');
    console.log(`[Lyrics] Successfully wrote .lrc sidecar file: ${sidecarPath}`);
    return true;
  } catch (err) {
    console.warn(`[Lyrics] Could not write LRC sidecar next to ${audioFilePath}:`, err);
    return false;
  }
}
