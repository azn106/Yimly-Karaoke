import React, { useState, useEffect } from 'react';
import { X, Search, Plus, Check, Music, Loader2, AlertCircle, Download, Library as LibraryIcon } from 'lucide-react';
import { Playlist, PlaylistSongItem } from '../../types';
import LyricBadges from '../LyricBadges';

interface AddSongsModalProps {
  isOpen: boolean;
  playlist: Playlist | null;
  onClose: () => void;
  onSongAdded: (song: PlaylistSongItem) => void;
}

type SourceTab = 'library' | 'external';

const normalize = (value: unknown) => String(value || '').trim().toLocaleLowerCase().replace(/\\s+/g, ' ');

export default function AddSongsModal({ isOpen, playlist, onClose, onSongAdded }: AddSongsModalProps) {
  const [sourceTab, setSourceTab] = useState<SourceTab>('library');
  const [search, setSearch] = useState('');
  const [allSongs, setAllSongs] = useState<any[]>([]);
  const [externalSongs, setExternalSongs] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [externalLoading, setExternalLoading] = useState(false);
  const [addingId, setAddingId] = useState<number | null>(null);
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null);
  const [downloadMessage, setDownloadMessage] = useState('');
  const [addedIds, setAddedIds] = useState<Set<number>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [externalError, setExternalError] = useState<string | null>(null);
  const [downloadSettings, setDownloadSettings] = useState<any>({});

  useEffect(() => {
    if (!isOpen || !playlist) return;
    setSourceTab('library');
    setSearch('');
    setExternalSongs([]);
    setExternalError(null);
    const existing = new Set<number>();
    if (Array.isArray(playlist.songs)) playlist.songs.forEach((song) => existing.add(song.id));
    setAddedIds(existing);
    loadLibrarySongs();
    fetch('/api/downloader/settings').then(async (res) => {
      if (res.ok) setDownloadSettings(await res.json());
    }).catch(() => {});
  }, [isOpen, playlist]);

  const loadLibrarySongs = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/songs');
      if (!res.ok || !res.headers.get('content-type')?.includes('application/json')) throw new Error('Failed to load songs');
      const data = await res.json();
      setAllSongs(Array.isArray(data) ? data : []);
    } catch (e) {
      console.error(e);
      setError('Could not load library songs');
    } finally {
      setLoading(false);
    }
  };

  if (!isOpen || !playlist) return null;

  const filteredSongs = allSongs.filter((song) => {
    if (!search.trim()) return true;
    const q = normalize(search);
    return normalize(song.title).includes(q) || normalize(song.artist).includes(q) || normalize(song.album).includes(q);
  });

  const appendSongToPlaylist = async (song: any) => {
    if (addedIds.has(Number(song.id))) return;
    const res = await fetch(`/api/playlists/${playlist.id}/songs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ songId: song.id }),
    });
    const inserted = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(inserted.error || 'Failed to add song to playlist');
    setAddedIds((prev) => new Set(prev).add(Number(song.id)));
    onSongAdded({
      playlistSongId: inserted.id,
      position: inserted.position,
      addedAt: inserted.addedAt,
      id: Number(song.id),
      title: song.title,
      artist: song.artist,
      artists: song.artists,
      album: song.album,
      albumId: song.albumId,
      duration: song.duration,
      variant: song.variant,
      hasArtwork: song.hasArtwork,
      hasLrc: song.hasLrc,
      hasElrc: song.hasElrc,
    });
  };

  const handleAddSong = async (song: any) => {
    if (addingId !== null || addedIds.has(Number(song.id))) return;
    setAddingId(Number(song.id));
    try {
      await appendSongToPlaylist(song);
    } catch (e: any) {
      alert(e.message || 'Failed to add song to playlist');
    } finally {
      setAddingId(null);
    }
  };

  const handleExternalSearch = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (!search.trim() || externalLoading || downloadingKey) return;
    setExternalLoading(true);
    setExternalError(null);
    setExternalSongs([]);
    try {
      const res = await fetch('/api/downloader/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ urlOrQuery: search.trim(), offset: 0 }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'External search failed');
      setExternalSongs(Array.isArray(data.tracks) ? data.tracks : []);
      if (!Array.isArray(data.tracks) || data.tracks.length === 0) setExternalError('No external results found. Try another song or artist.');
    } catch (e: any) {
      setExternalError(e.message || 'External search failed');
    } finally {
      setExternalLoading(false);
    }
  };

  const handleDownloadAndAdd = async (track: any) => {
    const key = `${normalize(track.title)}|${normalize(track.artist)}`;
    if (downloadingKey) return;
    setDownloadingKey(key);
    setExternalError(null);
    setDownloadMessage(`Downloading “${track.title}”...`);
    try {
      const startRes = await fetch('/api/downloader/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          libraryId: downloadSettings.libraryId,
          format: downloadSettings.format || 'mp3',
          quality: downloadSettings.quality || '320k',
          downloadLyrics: downloadSettings.downloadLyrics !== false,
          sourceType: 'search',
          tracks: [track],
        }),
      });
      const startData = await startRes.json().catch(() => ({}));
      if (!startRes.ok || !startData.jobId) throw new Error(startData.error || 'Could not start download');

      let completedJob: any = null;
      const deadline = Date.now() + 15 * 60 * 1000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => window.setTimeout(resolve, 1500));
        const jobRes = await fetch(`/api/downloader/jobs/${startData.jobId}`);
        const job = await jobRes.json().catch(() => ({}));
        if (!jobRes.ok) throw new Error(job.error || 'Could not check download status');
        if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
          completedJob = job;
          break;
        }
        const current = Array.isArray(job.tracks) ? job.tracks[0] : null;
        setDownloadMessage(current?.status === 'downloading' ? `Downloading “${track.title}” · ${current.progress || 0}%` : `Preparing “${track.title}”...`);
      }
      if (!completedJob) throw new Error('Download is taking longer than expected. Check Downloads and add the song from Library when it finishes.');
      const downloaded = Array.isArray(completedJob.tracks) ? completedJob.tracks[0] : null;
      if (completedJob.status !== 'completed' || downloaded?.status !== 'completed') {
        throw new Error(downloaded?.error || 'Download failed. The playlist was not changed.');
      }

      // The downloader indexes completed files into the library before marking the track complete.
      const libraryRes = await fetch('/api/songs');
      if (!libraryRes.ok) throw new Error('Download completed, but the library could not be refreshed. The playlist was not changed.');
      const librarySongs = await libraryRes.json();
      const match = (Array.isArray(librarySongs) ? librarySongs : []).find((song: any) =>
        normalize(song.title) === normalize(track.title) && normalize(song.artist) === normalize(track.artist)
      );
      if (!match) throw new Error('Download completed, but the new library song could not be matched safely. The playlist was not changed.');
      await appendSongToPlaylist(match);
      setAllSongs((previous) => previous.some((song) => Number(song.id) === Number(match.id)) ? previous : [match, ...previous]);
      setDownloadMessage(`Downloaded and added “${match.title}” to this playlist.`);
    } catch (e: any) {
      setExternalError(e.message || 'Download failed. The playlist was not changed.');
      setDownloadMessage('');
    } finally {
      setDownloadingKey(null);
    }
  };

  const formatDuration = (seconds?: number) => {
    if (!seconds) return '--:--';
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
  };

  const renderSongRow = (song: any, external = false) => {
    const key = `${normalize(song.title)}|${normalize(song.artist)}`;
    const isAdded = !external && addedIds.has(Number(song.id));
    const isAdding = !external && addingId === Number(song.id);
    const isDownloading = downloadingKey === key;
    return (
      <div key={external ? key : song.id} className="p-3 flex items-center justify-between hover:bg-white/5 rounded-xl transition-colors gap-3">
        <div className="flex items-center gap-3 min-w-0 flex-1">
          <div className="w-10 h-10 rounded-lg bg-zinc-800 border border-white/10 flex items-center justify-center shrink-0 overflow-hidden">
            {(external ? song.artworkUrl : song.hasArtwork) ? (
              <img src={external ? song.artworkUrl : `/api/songs/${song.id}/artwork`} alt={song.title} className="w-full h-full object-cover" onError={(e) => { (e.target as HTMLElement).style.display = 'none'; }} />
            ) : <Music className="w-4 h-4 text-zinc-400" />}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-white truncate block">{song.title}</span>
              {!external && <LyricBadges hasLrc={song.hasLrc} hasElrc={song.hasElrc} />}
            </div>
            <span className="text-[11px] text-zinc-400 truncate block">{song.artist} {song.album ? `• ${song.album}` : ''}</span>
          </div>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <span className="text-zinc-500 font-mono text-xs hidden sm:inline">{formatDuration(song.duration)}</span>
          <button
            type="button"
            onClick={() => external ? handleDownloadAndAdd(song) : handleAddSong(song)}
            disabled={Boolean(downloadingKey) || (external ? false : (isAdded || isAdding))}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition-all disabled:opacity-60 ${isAdded ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30' : 'bg-[#F472B6]/15 hover:bg-[#F472B6] text-[#F472B6] hover:text-white border border-[#F472B6]/30'}`}
          >
            {isDownloading || isAdding ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : isAdded ? <Check className="w-3.5 h-3.5" /> : external ? <Download className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
            <span>{isAdded ? 'Added' : external ? (isDownloading ? 'Downloading' : 'Download & Add') : 'Add'}</span>
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
      <div className="w-full max-w-2xl bg-[#141622] border border-white/10 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]" onClick={(e) => e.stopPropagation()}>
        <div className="px-6 py-5 border-b border-white/5 flex items-center justify-between">
          <div>
            <h2 className="text-lg font-bold text-white tracking-tight">Add Songs to Playlist</h2>
            <p className="text-xs text-zinc-400 mt-0.5 truncate max-w-sm">Adding to <span className="text-white font-medium">{playlist.name}</span></p>
          </div>
          <button type="button" onClick={onClose} className="p-1.5 text-zinc-400 hover:text-white hover:bg-white/5 rounded-lg transition-colors"><X className="w-5 h-5" /></button>
        </div>

        <div className="px-4 pt-4 bg-[#0D0E15]">
          <div className="grid grid-cols-2 gap-2 p-1 rounded-xl bg-[#141622] border border-white/10">
            <button type="button" onClick={() => { setSourceTab('library'); setExternalError(null); }} className={`py-2.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-2 transition-colors ${sourceTab === 'library' ? 'bg-[#F472B6] text-white shadow-lg shadow-[#F472B6]/20' : 'text-zinc-400 hover:text-white'}`}><LibraryIcon className="w-4 h-4" /> Library</button>
            <button type="button" onClick={() => { setSourceTab('external'); setExternalError(null); }} className={`py-2.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-2 transition-colors ${sourceTab === 'external' ? 'bg-[#F472B6] text-white shadow-lg shadow-[#F472B6]/20' : 'text-zinc-400 hover:text-white'}`}><Search className="w-4 h-4" /> External</button>
          </div>
          <form onSubmit={sourceTab === 'external' ? handleExternalSearch : (e) => e.preventDefault()} className="py-4">
            <div className="relative">
              <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-400" />
              <input type="text" autoFocus placeholder={sourceTab === 'library' ? 'Search downloaded songs in your library...' : 'Search songs to download and add...'} value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => { if (sourceTab === 'external' && e.key === 'Enter') handleExternalSearch(e); }} className="w-full pl-10 pr-4 py-2.5 bg-[#141622] border border-white/10 rounded-xl text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-[#F472B6] focus:ring-1 focus:ring-[#F472B6] transition-all" />
            </div>
            {sourceTab === 'external' && <button type="submit" disabled={!search.trim() || externalLoading || Boolean(downloadingKey)} className="mt-3 w-full py-2.5 rounded-xl bg-[#F472B6] hover:bg-[#DB2777] text-white text-xs font-semibold disabled:opacity-50 flex items-center justify-center gap-2">{externalLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}Search External Music</button>}
          </form>
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-white/5 max-h-96 p-2">
          {sourceTab === 'library' && loading && <div className="py-16 text-center text-zinc-400 text-xs flex flex-col items-center gap-2"><Loader2 className="w-6 h-6 animate-spin text-[#F472B6]" /><span>Loading media library...</span></div>}
          {sourceTab === 'library' && error && <div className="p-4 m-4 bg-red-950/40 border border-red-500/30 rounded-xl text-red-300 text-xs flex items-center gap-2"><AlertCircle className="w-4 h-4 text-red-400 shrink-0" /><span>{error}</span></div>}
          {sourceTab === 'library' && !loading && !error && filteredSongs.map((song) => renderSongRow(song))}
          {sourceTab === 'library' && !loading && !error && filteredSongs.length === 0 && <div className="py-16 text-center text-zinc-500 text-xs">No matching downloaded songs found in Library.</div>}
          {sourceTab === 'external' && externalLoading && <div className="py-16 text-center text-zinc-400 text-xs flex flex-col items-center gap-2"><Loader2 className="w-6 h-6 animate-spin text-[#F472B6]" /><span>Searching external music...</span></div>}
          {sourceTab === 'external' && !externalLoading && externalSongs.map((song) => renderSongRow(song, true))}
          {sourceTab === 'external' && !externalLoading && externalSongs.length === 0 && !externalError && <div className="py-16 text-center text-zinc-500 text-xs">Search for a song or artist to find music outside your library.</div>}
          {sourceTab === 'external' && externalError && <div className="p-4 m-3 bg-red-950/40 border border-red-500/30 rounded-xl text-red-300 text-xs flex items-center gap-2"><AlertCircle className="w-4 h-4 shrink-0" /><span>{externalError}</span></div>}
        </div>

        {downloadMessage && <div className="px-5 py-3 border-t border-white/5 bg-[#0D0E15] text-xs text-[#F9A8D4]">{downloadMessage}</div>}
        <div className="px-6 py-4 border-t border-white/5 bg-[#0E0F17] flex justify-between items-center">
          <span className="text-xs text-zinc-400">{addedIds.size} song{addedIds.size === 1 ? '' : 's'} in playlist</span>
          <button type="button" onClick={onClose} className="px-5 py-2 bg-[#F472B6] hover:bg-[#DB2777] text-white rounded-xl text-xs font-semibold shadow-md shadow-[#F472B6]/20 transition-colors">Done</button>
        </div>
      </div>
    </div>
  );
}
