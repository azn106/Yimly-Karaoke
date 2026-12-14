import { getSettings } from '../karaoke-sync-config.js';
import { isLrcContentValid } from '../lib/lyrics.js';
import { LyricProviderId, RawLyricResult, FetchLyricOptions, parseLrc } from './types.js';
import { fetchMusixmatchLyrics, fetchMusixmatchStandardLrc } from './musixmatchAdapter.js';
import { fetchNeteaseLyrics } from './netease.js';
import { fetchQQMusicLyrics } from './qqmusic.js';
import { fetchKugouLyrics } from './kugou.js';
import { fetchLrclibLyrics } from './lrclibAdapter.js';

export const DEFAULT_PROVIDER_ORDER: LyricProviderId[] = [
  'netease',
  'qqmusic',
  'kugou',
  'musixmatch',
  'lrclib',
];

export const PROVIDER_DISPLAY_NAMES: Record<LyricProviderId, string> = {
  netease: 'NetEase (YRC)',
  qqmusic: 'QQ Music (QRC)',
  kugou: 'Kugou (KRC)',
  musixmatch: 'Musixmatch (Richsync)',
  lrclib: 'LRCLIB (Synced LRC)',
};

export function getActiveProviderList(): LyricProviderId[] {
  try {
    const settings = getSettings();
    const configured = (settings.lyrics as any)?.providers;
    if (Array.isArray(configured) && configured.length > 0) {
      return configured.filter((p): p is LyricProviderId =>
        ['netease', 'qqmusic', 'kugou', 'musixmatch', 'lrclib'].includes(p)
      );
    }
  } catch {}
  return [...DEFAULT_PROVIDER_ORDER];
}

export interface PipelineStepDiagnostic {
  provider: LyricProviderId;
  searched: boolean;
  found: boolean;
  error?: string;
}

export interface DualLyricProviderHandlers {
  netease?: (title: string, artist: string, options?: FetchLyricOptions) => Promise<RawLyricResult>;
  qqmusic?: (title: string, artist: string, options?: FetchLyricOptions) => Promise<RawLyricResult>;
  kugou?: (title: string, artist: string, options?: FetchLyricOptions) => Promise<RawLyricResult>;
  musixmatchElrc?: (title: string, artist: string, options?: FetchLyricOptions) => Promise<RawLyricResult>;
  musixmatchLrc?: (title: string, artist: string, options?: FetchLyricOptions) => Promise<RawLyricResult>;
  lrclib?: (title: string, artist: string, options?: FetchLyricOptions) => Promise<RawLyricResult>;
}

export interface DualLyricRetrievalResult {
  elrcResult?: {
    elrc: string;
    source: LyricProviderId;
    format: string;
    lineCount: number;
    wordCount: number;
    trackTitle?: string;
    trackArtist?: string;
  };
  lrcResult?: {
    lrc: string;
    source: LyricProviderId;
    format: string;
    lineCount: number;
    trackTitle?: string;
    trackArtist?: string;
  };
  lrcSteps: PipelineStepDiagnostic[];
  elrcSteps: PipelineStepDiagnostic[];
  steps: {
    provider: LyricProviderId;
    searched: boolean;
    yrcOrFineFound: boolean;
    lrcFound: boolean;
    error?: string;
  }[];
}

const CREDIT_LINE_REGEX = /^(作词|作曲|编曲|lyrics by|written by|produced by|title:|artist:|album:|纯音乐|没有填词)/i;

/**
 * Validates that a candidate string is genuine standard line-synchronised LRC
 * (contains timed [mm:ss.xx] lyric lines and no word-level eLRC tags).
 */
export function isValidStandardLrcResult(lrc?: string | null): lrc is string {
  if (!lrc || typeof lrc !== 'string' || lrc.trim().length === 0) {
    return false;
  }
  if (!isLrcContentValid(lrc)) {
    return false;
  }
  const parsed = parseLrc(lrc);
  if (parsed.isEnhanced) {
    return false;
  }
  const substantiveLines = parsed.lines.filter(l => {
    const text = l.text.trim();
    return text.length > 0 && !CREDIT_LINE_REGEX.test(text);
  });
  return substantiveLines.length > 0;
}

/**
 * Validates that a candidate string is genuine word-synchronised eLRC
 * (contains real <mm:ss.xx> word-level timestamps on substantive lyric lines).
 * Ordinary LRC without word timestamps is always rejected.
 */
export function isValidWordSyncedElrcResult(elrc?: string | null): elrc is string {
  if (!elrc || typeof elrc !== 'string' || elrc.trim().length === 0) {
    return false;
  }
  const wordTags = elrc.match(/<\d{1,3}:\d{2}(?:\.\d{1,3})?>/g);
  if (!wordTags || wordTags.length === 0) {
    return false;
  }
  const parsed = parseLrc(elrc);
  if (!parsed.isEnhanced) {
    return false;
  }
  const substantiveWordLines = parsed.lines.filter(l => {
    if (!l.enhancedWords || l.enhancedWords.length === 0) return false;
    const text = (l.text || l.enhancedWords.map(w => w.text).join(' ')).trim();
    return text.length > 0 && !CREDIT_LINE_REGEX.test(text);
  });
  return substantiveWordLines.length > 0;
}

function resolveHandlers(overrides?: DualLyricProviderHandlers): Required<DualLyricProviderHandlers> {
  return {
    netease: overrides?.netease || fetchNeteaseLyrics,
    qqmusic: overrides?.qqmusic || fetchQQMusicLyrics,
    kugou: overrides?.kugou || fetchKugouLyrics,
    musixmatchElrc: overrides?.musixmatchElrc || fetchMusixmatchLyrics,
    musixmatchLrc: overrides?.musixmatchLrc || fetchMusixmatchStandardLrc,
    lrclib: overrides?.lrclib || fetchLrclibLyrics,
  };
}

/**
 * Pipeline A — Independent Standard LRC retrieval across all 5 providers in strict order.
 */
export async function runLrcPipeline(
  title: string,
  artist: string,
  options?: {
    album?: string;
    duration?: number;
    leadInMs?: number;
    providers?: LyricProviderId[];
    onLog?: (msg: string) => void;
    providerHandlers?: DualLyricProviderHandlers;
  }
): Promise<{
  result?: DualLyricRetrievalResult['lrcResult'];
  rawResult?: RawLyricResult;
  steps: PipelineStepDiagnostic[];
}> {
  const log = options?.onLog || (() => {});
  const providers = options?.providers || getActiveProviderList();
  const handlers = resolveHandlers(options?.providerHandlers);
  const effectiveLeadInMs = options?.leadInMs !== undefined
    ? options.leadInMs
    : (getSettings().lyrics?.elrcLineLeadInMs ?? 500);

  const steps: PipelineStepDiagnostic[] = [];
  let lrcResult: DualLyricRetrievalResult['lrcResult'];
  let rawResult: RawLyricResult | undefined;

  log(`[LRC Pipeline] Starting independent search for "${title}" by "${artist}" across [${providers.join(' -> ')}]`);

  for (const provider of providers) {
    const providerName = PROVIDER_DISPLAY_NAMES[provider] || provider;
    const stepInfo: PipelineStepDiagnostic = {
      provider,
      searched: true,
      found: false,
    };

    log(`[LRC Pipeline] Querying #${steps.length + 1}: ${providerName}...`);

    try {
      const fetchOpts: FetchLyricOptions = {
        album: options?.album,
        duration: options?.duration,
        leadInMs: effectiveLeadInMs,
        onLog: log,
      };

      let provRes: RawLyricResult;
      if (provider === 'netease') {
        provRes = await handlers.netease(title, artist, fetchOpts);
      } else if (provider === 'qqmusic') {
        provRes = await handlers.qqmusic(title, artist, fetchOpts);
      } else if (provider === 'kugou') {
        provRes = await handlers.kugou(title, artist, fetchOpts);
      } else if (provider === 'musixmatch') {
        provRes = await handlers.musixmatchLrc(title, artist, fetchOpts);
      } else {
        provRes = await handlers.lrclib(title, artist, fetchOpts);
      }

      if (provRes?.success && isValidStandardLrcResult(provRes.lrc)) {
        const lines = provRes.lrc.split('\n').filter(Boolean);
        lrcResult = {
          lrc: provRes.lrc,
          source: provider,
          format: 'LRC',
          lineCount: lines.length,
          trackTitle: provRes.trackTitle,
          trackArtist: provRes.trackArtist,
        };
        rawResult = {
          ...provRes,
          success: true,
          source: provider,
          format: 'LRC',
          lrc: provRes.lrc,
        };
        stepInfo.found = true;
        steps.push(stepInfo);
        log(`[LRC Pipeline] Found valid standard LRC via ${providerName} (${lines.length} lines). Stopping LRC pipeline.`);
        break;
      }

      stepInfo.error = provRes?.error || `${providerName} did not return valid standard line-synchronised LRC`;
      log(`[LRC Pipeline] ${providerName} did not provide valid LRC: ${stepInfo.error}`);
    } catch (err: any) {
      stepInfo.error = err?.message || `Error querying ${providerName}`;
      log(`[LRC Pipeline] Error querying ${providerName}: ${stepInfo.error}`);
    }

    steps.push(stepInfo);
  }

  return { result: lrcResult, rawResult, steps };
}

/**
 * Pipeline B — Independent Word-Synchronised eLRC retrieval across all 5 providers in strict order.
 * Queries LRCLIB in 5th position, but strictly rejects ordinary LRC and never manufactures word timestamps.
 */
export async function runElrcPipeline(
  title: string,
  artist: string,
  options?: {
    album?: string;
    duration?: number;
    leadInMs?: number;
    providers?: LyricProviderId[];
    onLog?: (msg: string) => void;
    providerHandlers?: DualLyricProviderHandlers;
  }
): Promise<{
  result?: DualLyricRetrievalResult['elrcResult'];
  rawResult?: RawLyricResult;
  steps: PipelineStepDiagnostic[];
}> {
  const log = options?.onLog || (() => {});
  const providers = options?.providers || getActiveProviderList();
  const handlers = resolveHandlers(options?.providerHandlers);
  const effectiveLeadInMs = options?.leadInMs !== undefined
    ? options.leadInMs
    : (getSettings().lyrics?.elrcLineLeadInMs ?? 500);

  const steps: PipelineStepDiagnostic[] = [];
  let elrcResult: DualLyricRetrievalResult['elrcResult'];
  let rawResult: RawLyricResult | undefined;

  log(`[eLRC Pipeline] Starting independent search for "${title}" by "${artist}" across [${providers.join(' -> ')}]`);

  for (const provider of providers) {
    const providerName = PROVIDER_DISPLAY_NAMES[provider] || provider;
    const stepInfo: PipelineStepDiagnostic = {
      provider,
      searched: true,
      found: false,
    };

    log(`[eLRC Pipeline] Querying #${steps.length + 1}: ${providerName}...`);

    try {
      const fetchOpts: FetchLyricOptions = {
        album: options?.album,
        duration: options?.duration,
        leadInMs: effectiveLeadInMs,
        onLog: log,
      };

      let provRes: RawLyricResult;
      if (provider === 'netease') {
        provRes = await handlers.netease(title, artist, fetchOpts);
      } else if (provider === 'qqmusic') {
        provRes = await handlers.qqmusic(title, artist, fetchOpts);
      } else if (provider === 'kugou') {
        provRes = await handlers.kugou(title, artist, fetchOpts);
      } else if (provider === 'musixmatch') {
        provRes = await handlers.musixmatchElrc(title, artist, fetchOpts);
      } else {
        provRes = await handlers.lrclib(title, artist, fetchOpts);
      }

      if (provider === 'lrclib') {
        // LRCLIB must be queried in position 5, but its ordinary LRC must never count as eLRC.
        stepInfo.error = provRes?.success
          ? 'LRCLIB provides standard LRC only (never accepted as word-synchronised eLRC)'
          : (provRes?.error || 'No matching tracks found on LRCLIB');
        log(`[eLRC Pipeline] ${stepInfo.error}`);
        steps.push(stepInfo);
        continue;
      }

      if (provRes?.success && isValidWordSyncedElrcResult(provRes.elrc)) {
        const lines = provRes.elrc.split('\n').filter(Boolean);
        const wordCount = (provRes.elrc.match(/<\d{1,3}:\d{2}(?:\.\d{1,3})?>/g) || []).length;
        elrcResult = {
          elrc: provRes.elrc,
          source: provider,
          format: provRes.format,
          lineCount: lines.length,
          wordCount,
          trackTitle: provRes.trackTitle,
          trackArtist: provRes.trackArtist,
        };
        rawResult = {
          ...provRes,
          success: true,
          source: provider,
          elrc: provRes.elrc,
        };
        stepInfo.found = true;
        steps.push(stepInfo);
        log(`[eLRC Pipeline] Found genuine word-synchronised eLRC via ${providerName} (${provRes.format}, ${lines.length} lines, ${wordCount} words). Stopping eLRC pipeline.`);
        break;
      }

      if (provRes?.success && provRes.lrc && !provRes.elrc) {
        stepInfo.error = `${providerName} returned line-synced LRC only (no word-synchronised eLRC)`;
      } else if (provRes?.success && provRes.elrc) {
        stepInfo.error = `${providerName} returned invalid or non-word-synchronised eLRC payload`;
      } else {
        stepInfo.error = provRes?.error || `${providerName} did not return genuine word-synchronised eLRC`;
      }
      log(`[eLRC Pipeline] ${providerName} did not provide valid eLRC: ${stepInfo.error}`);
    } catch (err: any) {
      stepInfo.error = err?.message || `Error querying ${providerName}`;
      log(`[eLRC Pipeline] Error querying ${providerName}: ${stepInfo.error}`);
    }

    steps.push(stepInfo);
  }

  return { result: elrcResult, rawResult, steps };
}

/**
 * Launches Pipeline A (Standard LRC) and Pipeline B (Word-Synchronised eLRC) concurrently
 * across the exact 5-provider order [NetEase -> QQ Music -> Kugou -> Musixmatch -> LRCLIB]
 * and awaits both before returning the combined independent results and diagnostics.
 */
export async function fetchSongDualLyrics(
  title: string,
  artist: string,
  album?: string,
  duration?: number,
  options?: {
    leadInMs?: number;
    providers?: LyricProviderId[];
    needElrc?: boolean;
    needLrc?: boolean;
    onLog?: (msg: string) => void;
    providerHandlers?: DualLyricProviderHandlers;
  }
): Promise<DualLyricRetrievalResult> {
  const log = options?.onLog || (() => {});
  const providers = options?.providers || getActiveProviderList();
  const effectiveLeadInMs = options?.leadInMs !== undefined
    ? options.leadInMs
    : (getSettings().lyrics?.elrcLineLeadInMs ?? 500);

  const needElrc = options?.needElrc !== false;
  const needLrc = options?.needLrc !== false;

  log(`[LyricEngine] Launching independent concurrent pipelines for "${title}" by "${artist}" across [${providers.join(' -> ')}] (need LRC: ${needLrc}, need eLRC: ${needElrc})`);

  const [lrcPipelineRes, elrcPipelineRes] = await Promise.all([
    needLrc
      ? runLrcPipeline(title, artist, {
          album,
          duration,
          leadInMs: effectiveLeadInMs,
          providers,
          onLog: log,
          providerHandlers: options?.providerHandlers,
        })
      : Promise.resolve({ result: undefined, rawResult: undefined, steps: [] as PipelineStepDiagnostic[] }),
    needElrc
      ? runElrcPipeline(title, artist, {
          album,
          duration,
          leadInMs: effectiveLeadInMs,
          providers,
          onLog: log,
          providerHandlers: options?.providerHandlers,
        })
      : Promise.resolve({ result: undefined, rawResult: undefined, steps: [] as PipelineStepDiagnostic[] }),
  ]);

  const lrcStepMap = new Map(lrcPipelineRes.steps.map(s => [s.provider, s]));
  const elrcStepMap = new Map(elrcPipelineRes.steps.map(s => [s.provider, s]));

  const steps: DualLyricRetrievalResult['steps'] = [];
  for (const provider of providers) {
    const lStep = lrcStepMap.get(provider);
    const eStep = elrcStepMap.get(provider);
    if (!lStep && !eStep) continue;

    const errors = [lStep?.error, eStep?.error].filter((e): e is string => Boolean(e));
    const uniqueErrors = Array.from(new Set(errors));

    steps.push({
      provider,
      searched: Boolean(lStep?.searched || eStep?.searched),
      yrcOrFineFound: Boolean(eStep?.found),
      lrcFound: Boolean(lStep?.found),
      error: uniqueErrors.length > 0 ? uniqueErrors.join(' | ') : undefined,
    });
  }

  log(`[LyricEngine] Dual search complete. LRC: ${lrcPipelineRes.result ? `Found via ${lrcPipelineRes.result.source}` : (needLrc ? 'NOT FOUND' : 'SKIPPED')}, eLRC: ${elrcPipelineRes.result ? `Found via ${elrcPipelineRes.result.source}` : (needElrc ? 'NOT FOUND' : 'SKIPPED')}`);

  return {
    elrcResult: elrcPipelineRes.result,
    lrcResult: lrcPipelineRes.result,
    lrcSteps: lrcPipelineRes.steps,
    elrcSteps: elrcPipelineRes.steps,
    steps,
  };
}

/**
 * Executes a prioritized fetch across enabled providers for word-synced eLRC
 */
export async function fetchUnifiedElrc(
  title: string,
  artist: string,
  album?: string,
  duration?: number,
  options?: {
    leadInMs?: number;
    providers?: LyricProviderId[];
    onLog?: (msg: string) => void;
    providerHandlers?: DualLyricProviderHandlers;
  }
): Promise<RawLyricResult> {
  const providers = options?.providers || getActiveProviderList();
  const pipelineRes = await runElrcPipeline(title, artist, {
    album,
    duration,
    leadInMs: options?.leadInMs,
    providers,
    onLog: options?.onLog,
    providerHandlers: options?.providerHandlers,
  });

  if (pipelineRes.rawResult && pipelineRes.result) {
    return pipelineRes.rawResult;
  }

  const errors = pipelineRes.steps
    .map(s => (s.error ? `${s.provider}: ${s.error}` : null))
    .filter((e): e is string => Boolean(e));

  return {
    success: false,
    source: providers[0] || 'musixmatch',
    format: 'Richsync',
    error: `All providers exhausted without finding word-synced lyrics. (${errors.join(' | ')})`,
  };
}

/**
 * Executes a prioritized fetch across enabled providers for standard line-synced LRC
 */
export async function fetchUnifiedLrc(
  title: string,
  artist: string,
  album?: string,
  duration?: number,
  options?: {
    providers?: LyricProviderId[];
    onLog?: (msg: string) => void;
    providerHandlers?: DualLyricProviderHandlers;
  }
): Promise<RawLyricResult> {
  const providers = options?.providers || getActiveProviderList();
  const pipelineRes = await runLrcPipeline(title, artist, {
    album,
    duration,
    providers,
    onLog: options?.onLog,
    providerHandlers: options?.providerHandlers,
  });

  if (pipelineRes.rawResult && pipelineRes.result) {
    return pipelineRes.rawResult;
  }

  return {
    success: false,
    source: providers[0] || 'musixmatch',
    format: 'LRC',
    error: 'All providers exhausted without finding line-synced LRC',
  };
}
