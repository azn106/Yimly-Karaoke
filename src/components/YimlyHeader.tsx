import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { Search, Download, ChevronRight, X, Loader2, Music2 } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';

type DownloadJob = {
  id: string;
  playlistName?: string | null;
  status: 'queued' | 'downloading' | 'completed' | 'failed' | 'cancelled';
  totalCount: number;
  completedCount: number;
  failedCount: number;
  createdAt?: number | string | null;
};

const labels: Record<string, string> = {
  '/': 'Home', '/library': 'Jukebox', '/rooms': 'Karaoke Room',
  '/settings': 'Settings', '/download': 'Downloads', '/users': 'Users',
};

export default function YimlyHeader() {
  const location = useLocation();
  const navigate = useNavigate();
  const [query, setQuery] = useState(() => new URLSearchParams(location.search).get('q') || '');
  const [jobs, setJobs] = useState<DownloadJob[]>([]);
  const [queueOpen, setQueueOpen] = useState(false);
  const [queueLoading, setQueueLoading] = useState(false);

  useEffect(() => {
    setQuery(new URLSearchParams(location.search).get('q') || '');
  }, [location.search]);

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      try {
        setQueueLoading(true);
        const response = await fetch('/api/downloader/jobs', { credentials: 'same-origin' });
        if (!response.ok) return;
        const data = await response.json();
        if (active) setJobs(Array.isArray(data.jobs) ? data.jobs : []);
      } catch { /* The queue button still links to Downloads when polling is unavailable. */ }
      finally { if (active) setQueueLoading(false); }
    };
    void refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => { active = false; window.clearInterval(timer); };
  }, []);

  const activeJobs = useMemo(() => jobs.filter(job => job.status === 'queued' || job.status === 'downloading'), [jobs]);
  const title = labels[location.pathname] || (location.pathname.startsWith('/rooms/') ? 'Karaoke Session' : 'Yimly');

  const submitSearch = (event: FormEvent) => {
    event.preventDefault();
    const value = query.trim();
    if (!value) return;
    navigate(`/library?tab=songs&q=${encodeURIComponent(value)}`);
  };

  return (
    <header className="relative z-30 flex min-h-[68px] shrink-0 items-center justify-between gap-4 border-b border-white/5 bg-[#11121A]/95 px-4 sm:px-6 lg:px-8 backdrop-blur-xl">
      <div className="flex min-w-0 items-center gap-2 text-sm text-zinc-400">
        <span className="hidden sm:inline">Yimly</span>
        <ChevronRight className="hidden h-4 w-4 sm:inline" />
        <span className="truncate font-semibold text-white">{title}</span>
      </div>
      <form onSubmit={submitSearch} className="flex min-w-0 flex-1 max-w-2xl items-center">
        <div className="flex w-full items-center gap-2 rounded-xl border border-white/10 bg-[#0A0B10] px-3 py-2 focus-within:border-[#F472B6]/50 focus-within:ring-2 focus-within:ring-[#F472B6]/10">
          <Search className="h-4 w-4 shrink-0 text-zinc-500" />
          <input value={query} onChange={event => setQuery(event.target.value)} placeholder="Search songs, artists, albums and playlists…" aria-label="Search Yimly catalogue" className="min-w-0 flex-1 bg-transparent text-sm text-white outline-none placeholder:text-zinc-500" />
          {query && <button type="button" onClick={() => setQuery('')} aria-label="Clear search" className="rounded p-1 text-zinc-500 hover:text-white"><X className="h-3.5 w-3.5" /></button>}
          <button type="submit" disabled={!query.trim()} className="hidden rounded-lg bg-[#F472B6] px-3 py-1.5 text-xs font-bold text-white transition hover:bg-[#DB2777] disabled:opacity-40 sm:block">Search</button>
        </div>
      </form>
      <div className="relative shrink-0">
        <button type="button" onClick={() => setQueueOpen(open => !open)} aria-expanded={queueOpen} aria-label="Open download queue" className={`relative flex h-10 items-center gap-2 rounded-xl border px-3 text-sm transition ${activeJobs.length ? 'border-[#F472B6]/30 bg-[#F472B6]/10 text-[#F472B6]' : 'border-white/10 bg-white/[0.03] text-zinc-300 hover:bg-white/[0.07]'}`}>
          <Download className="h-4 w-4" /><span className="hidden md:inline">Downloads</span>
          {activeJobs.length > 0 && <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-[#F472B6] px-1 text-[10px] font-bold text-white">{activeJobs.length}</span>}
          {queueLoading && activeJobs.length === 0 && <Loader2 className="h-3 w-3 animate-spin" />}
        </button>
        {queueOpen && <>
          <button type="button" aria-label="Close download queue" onClick={() => setQueueOpen(false)} className="fixed inset-0 z-40 cursor-default" />
          <div className="absolute right-0 top-12 z-50 w-[min(92vw,380px)] overflow-hidden rounded-2xl border border-white/10 bg-[#141622] shadow-2xl shadow-black/50">
            <div className="flex items-center justify-between border-b border-white/10 px-4 py-3"><div><p className="text-sm font-bold text-white">Download queue</p><p className="text-[11px] text-zinc-500">Live status · refreshes every 5 seconds</p></div><button onClick={() => setQueueOpen(false)} className="rounded-lg p-1.5 text-zinc-400 hover:bg-white/5 hover:text-white" aria-label="Close"><X className="h-4 w-4" /></button></div>
            <div className="max-h-80 overflow-y-auto p-2">
              {jobs.length === 0 ? <div className="flex flex-col items-center gap-2 px-5 py-8 text-center"><Music2 className="h-8 w-8 text-zinc-600" /><p className="text-sm text-zinc-300">No recent downloads</p><p className="text-xs text-zinc-500">Search the catalogue to add music to your library.</p></div> : jobs.slice(0, 8).map(job => {
                const percent = job.totalCount > 0 ? Math.round((job.completedCount / job.totalCount) * 100) : 0;
                const busy = job.status === 'queued' || job.status === 'downloading';
                return <div key={job.id} className="rounded-xl px-3 py-2.5 hover:bg-white/[0.04]"><div className="flex items-center justify-between gap-3"><p className="truncate text-xs font-semibold text-white">{job.playlistName || 'Music download'}</p><span className={`shrink-0 text-[10px] font-semibold uppercase ${busy ? 'text-[#F472B6]' : job.status === 'completed' ? 'text-emerald-400' : 'text-zinc-500'}`}>{job.status}</span></div><div className="mt-2 h-1 overflow-hidden rounded-full bg-white/10"><div className="h-full rounded-full bg-[#F472B6] transition-all" style={{ width: `${percent}%` }} /></div><p className="mt-1.5 text-[10px] text-zinc-500">{job.completedCount}/{job.totalCount} tracks complete{job.failedCount ? ` · ${job.failedCount} failed` : ''}</p></div>;
              })}
            </div>
            <button type="button" onClick={() => { setQueueOpen(false); navigate('/download'); }} className="w-full border-t border-white/10 px-4 py-3 text-left text-xs font-bold text-[#F472B6] hover:bg-white/[0.04]">Open download manager <span className="float-right">→</span></button>
          </div>
        </>}
      </div>
    </header>
  );
}
