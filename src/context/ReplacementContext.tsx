import React, { createContext, useContext, useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { useLocation } from 'react-router-dom';
import { ReplacementJobInfo } from '../components/jukebox/ReplacementBadge';

interface ReplacementContextType {
  activeJobs: ReplacementJobInfo[];
  recentJobs: Map<string, ReplacementJobInfo>;
  refresh: () => Promise<void>;
  getSongReplacements: (songId?: number) => {
    audioJob?: ReplacementJobInfo;
    instrumentalJob?: ReplacementJobInfo;
    jobs: ReplacementJobInfo[];
  };
}

const ReplacementContext = createContext<ReplacementContextType | undefined>(undefined);

const RETENTION_MS = 8000; // Keep completed/failed badges visible for 8 seconds

function serializeJobs(jobs: ReplacementJobInfo[]): string {
  return jobs
    .map((j) => `${j.jobId}:${j.type}:${j.songId}:${j.status}:${j.progress}:${j.message || ''}:${j.error || ''}`)
    .join('|');
}

export const ReplacementProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const location = useLocation();
  const [activeJobs, setActiveJobs] = useState<ReplacementJobInfo[]>([]);
  const [recentJobs, setRecentJobs] = useState<Map<string, { job: ReplacementJobInfo; expiry: number }>>(new Map());
  const isPollingRef = useRef(false);
  const authBlockedRef = useRef(false);
  const lastSignatureRef = useRef('');
  const hasActiveJobsRef = useRef(false);

  const isAuthSkippedRoute =
    location.pathname === '/login' ||
    location.pathname === '/setup' ||
    location.pathname === '/join';

  useEffect(() => {
    // Reset auth backoff when navigating to another page
    authBlockedRef.current = false;
  }, [location.pathname]);

  const fetchActiveJobs = useCallback(async (force = false) => {
    if (isPollingRef.current) return;
    if (!force && (isAuthSkippedRoute || authBlockedRef.current)) return;
    if (!force && typeof document !== 'undefined' && document.hidden) return;

    isPollingRef.current = true;
    try {
      const res = await fetch('/api/songs/replace-status/active', {
        headers: {
          'Cache-Control': 'no-cache',
        },
      });
      if (res.status === 401 || res.status === 403) {
        authBlockedRef.current = true;
        return;
      }
      if (res.ok) {
        authBlockedRef.current = false;
        const data = await res.json();
        const incomingJobs: ReplacementJobInfo[] = Array.isArray(data.jobs) ? data.jobs : [];
        hasActiveJobsRef.current = incomingJobs.some(
          (j) => j.status !== 'completed' && j.status !== 'failed'
        );

        const nextSig = serializeJobs(incomingJobs);
        if (nextSig !== lastSignatureRef.current) {
          lastSignatureRef.current = nextSig;
          setActiveJobs(incomingJobs);
        }

        // Update recentJobs retention map only when needed (entries expired or incoming jobs present)
        setRecentJobs((prev) => {
          const now = Date.now();
          let hasExpired = false;
          for (const item of prev.values()) {
            if (item.expiry <= now) {
              hasExpired = true;
              break;
            }
          }
          if (!hasExpired && incomingJobs.length === 0) {
            return prev;
          }

          const next = new Map(prev);
          if (hasExpired) {
            for (const [key, item] of next.entries()) {
              if (item.expiry <= now) {
                next.delete(key);
              }
            }
          }

          for (const job of incomingJobs) {
            const key = `${job.type}_${job.songId}`;
            if (job.status === 'completed' || job.status === 'failed') {
              next.set(key, { job, expiry: now + RETENTION_MS });
            } else {
              next.set(key, { job, expiry: now + RETENTION_MS * 2 });
            }
          }

          return next;
        });
      }
    } catch {
      // Ignore polling errors
    } finally {
      isPollingRef.current = false;
    }
  }, [isAuthSkippedRoute]);

  useEffect(() => {
    if (isAuthSkippedRoute) return;

    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;

    const scheduleNext = () => {
      if (cancelled) return;
      if (timer) clearTimeout(timer);
      if ((typeof document !== 'undefined' && document.hidden) || authBlockedRef.current) return;
      const delay = hasActiveJobsRef.current ? 1000 : 3000;
      timer = setTimeout(async () => {
        if (cancelled) return;
        await fetchActiveJobs();
        scheduleNext();
      }, delay);
    };

    const onVisibilityChange = () => {
      if (typeof document === 'undefined' || document.hidden) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      } else if (!cancelled && !authBlockedRef.current) {
        fetchActiveJobs().then(scheduleNext);
      }
    };

    fetchActiveJobs().then(scheduleNext);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [fetchActiveJobs, isAuthSkippedRoute]);

  const refresh = useCallback(async () => {
    authBlockedRef.current = false;
    await fetchActiveJobs(true);
  }, [fetchActiveJobs]);

  const getSongReplacements = useCallback((songId?: number) => {
    if (!songId) {
      return { audioJob: undefined, instrumentalJob: undefined, jobs: [] };
    }

    const audioKey = `replace_audio_${songId}`;
    const instKey = `replace_instrumental_${songId}`;

    const audioJob = recentJobs.get(audioKey)?.job;
    const instrumentalJob = recentJobs.get(instKey)?.job;

    const jobs: ReplacementJobInfo[] = [];
    if (audioJob) jobs.push(audioJob);
    if (instrumentalJob) jobs.push(instrumentalJob);

    return { audioJob, instrumentalJob, jobs };
  }, [recentJobs]);

  const recentJobsMap = useMemo(
    () => new Map(Array.from(recentJobs.entries()).map(([k, v]) => [k, v.job])),
    [recentJobs]
  );

  const contextValue = useMemo(
    () => ({
      activeJobs,
      recentJobs: recentJobsMap,
      refresh,
      getSongReplacements,
    }),
    [activeJobs, recentJobsMap, refresh, getSongReplacements]
  );

  return (
    <ReplacementContext.Provider value={contextValue}>
      {children}
    </ReplacementContext.Provider>
  );
};

export function useSongReplacement(songId?: number) {
  const context = useContext(ReplacementContext);
  if (!context) {
    return {
      audioJob: undefined,
      instrumentalJob: undefined,
      jobs: [],
      refresh: async () => {},
    };
  }

  const { audioJob, instrumentalJob, jobs } = context.getSongReplacements(songId);

  return {
    audioJob,
    instrumentalJob,
    jobs,
    refresh: context.refresh,
  };
}

export function useReplacementQueue() {
  const context = useContext(ReplacementContext);
  if (!context) {
    return {
      activeJobs: [],
      refresh: async () => {},
    };
  }
  return {
    activeJobs: context.activeJobs,
    refresh: context.refresh,
  };
}
