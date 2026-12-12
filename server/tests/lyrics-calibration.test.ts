import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'http';
import fs from 'fs';
import path from 'path';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import cookieParser from 'cookie-parser';
import { WebSocketServer } from 'ws';

import {
  calculateCalibratedOffsetMs,
  clampLyricOffsetMs,
  formatCalibrationTimestamp,
  getCalibrationTargetTimeSec,
} from '../../src/utils/lyricsCalibration.ts';
import { getQQSession, resetQQSessionCacheForTests } from '../lyrics/qqmusic.js';
import { getMusixmatchTokenCachePath } from '../musixmatch.js';
import { resolveDataDir } from '../lib/paths.js';
import { db, setupDatabase } from '../db/index.js';
import { users, libraries, artists, songs } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import songRoutes from '../routes/songs.js';
import karaokeRoutes from '../routes/karaoke.js';
import { setupWebSockets } from '../ws/index.js';

const TEST_SECRET = process.env.JWT_SECRET || 'test-secret-key-123456';

test('RM4: Tap-to-Calibrate offset calculation and clamping', () => {
  // Lyrics appear too late (lyric timestamp is 20.00s, singer hears it at 18.50s) -> +1500ms advances lyrics
  assert.equal(calculateCalibratedOffsetMs(20.0, 18.5), 1500);

  // Lyrics appear too early (lyric timestamp is 20.00s, singer hears it at 21.25s) -> -1250ms delays lyrics
  assert.equal(calculateCalibratedOffsetMs(20.0, 21.25), -1250);

  // Already aligned
  assert.equal(calculateCalibratedOffsetMs(15.32, 15.32), 0);

  // Non-finite inputs fail safely to 0
  assert.equal(calculateCalibratedOffsetMs(Number.NaN, 10), 0);
  assert.equal(calculateCalibratedOffsetMs(10, Infinity), 0);

  // Bounded clamping matches backend [-60000, 60000]
  assert.equal(calculateCalibratedOffsetMs(100.0, 10.0), 60000);
  assert.equal(calculateCalibratedOffsetMs(10.0, 100.0), -60000);
  assert.equal(clampLyricOffsetMs(1234.6), 1235);
});

test('RM4: getCalibrationTargetTimeSec supports LRC lines, eLRC words, and instrumental fallback', () => {
  const elrcLine = {
    time: 10.0,
    text: 'Hello bright world',
    words: [
      { text: 'Hello', start: 10.2 },
      { text: 'bright', start: 10.85 },
      { text: 'world', start: 11.4 },
    ],
  };

  assert.equal(getCalibrationTargetTimeSec(elrcLine), 10.0);
  assert.equal(getCalibrationTargetTimeSec(elrcLine, 0), 10.2);
  assert.equal(getCalibrationTargetTimeSec(elrcLine, 1), 10.85);
  assert.equal(getCalibrationTargetTimeSec(elrcLine, 2), 11.4);

  const lrcOnlyLine = { time: 42.75, text: 'Plain LRC line' };
  assert.equal(getCalibrationTargetTimeSec(lrcOnlyLine, 0), 42.75);
  assert.equal(formatCalibrationTimestamp(65.5), '01:05.50');
});

test('RM4: RoomSession tap-to-calibrate keeps audio mounted & uninterrupted and separates LRC vs eLRC UI', () => {
  const roomSessionSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/RoomSession.tsx'), 'utf-8');

  assert.match(roomSessionSrc, /data-tv-id="offset-adjust-button"/);
  assert.match(roomSessionSrc, /data-testid="lyrics-calibration-panel"/);
  assert.match(roomSessionSrc, /handleTapCalibrate\(/);

  // Verify the <audio ref={audioRef} ...> element is NOT gated behind !isCalibratingOffset
  const calibrationIdx = roomSessionSrc.indexOf('lyrics-calibration-panel');
  const audioIdx = roomSessionSrc.indexOf('ref={audioRef}');
  assert.ok(calibrationIdx > 0 && audioIdx > calibrationIdx, 'audioRef must remain mounted outside calibration view');

  // Verify handleTapCalibrate never calls pause(), stop, or seeks audioRef
  const handlerMatch = roomSessionSrc.match(/const handleTapCalibrate[\s\S]*?setIsCalibratingOffset\(false\);\s*\};/);
  assert.ok(handlerMatch, 'handleTapCalibrate handler must exist');
  assert.doesNotMatch(handlerMatch[0], /\.pause\(|\.currentTime\s*=/, 'Tap-to-calibrate must not pause or seek audio');
});

test('RM4: QQ Music session caching skips fallback error caching and deduplicates concurrent fetches', async () => {
  const origFetch = globalThis.fetch;
  resetQQSessionCacheForTests();
  let calls = 0;

  try {
    // 1. First request fails -> returns fallback without caching error
    globalThis.fetch = (async () => {
      calls++;
      throw new Error('Transient network failure');
    }) as any;
    const fallback = await getQQSession();
    assert.deepEqual(fallback, { uid: '0', sid: '0', userip: '' });
    assert.equal(calls, 1);

    // 2. Concurrent requests once healthy -> deduplicated into 1 network call and cached
    globalThis.fetch = (async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 20));
      return new Response(
        JSON.stringify({ request: { data: { session: { uid: 'u123', sid: 's456', userip: '1.2.3.4' } } } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as any;

    const [s1, s2, s3] = await Promise.all([getQQSession(), getQQSession(), getQQSession()]);
    assert.deepEqual(s1, { uid: 'u123', sid: 's456', userip: '1.2.3.4' });
    assert.deepEqual(s2, s1);
    assert.deepEqual(s3, s1);
    assert.equal(calls, 2, 'Concurrent calls after failure must share one upstream request');

    // 3. Subsequent call uses valid cached session without hitting upstream
    const s4 = await getQQSession();
    assert.deepEqual(s4, s1);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = origFetch;
    resetQQSessionCacheForTests();
  }
});

test('RM4: Kugou uses HTTPS endpoints and Musixmatch caches token inside resolveDataDir()', () => {
  const kugouSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/lyrics/kugou.ts'), 'utf-8');
  assert.doesNotMatch(kugouSrc, /http:\/\/[a-z0-9.-]*kugou\.com/i);

  const expectedTokenPath = path.join(resolveDataDir(), '.musixmatch_token');
  assert.equal(getMusixmatchTokenCachePath(), expectedTokenPath);
});

test('RM4: LRC & eLRC independent calibrated offsets persist per song without altering .lrc files on disk', async () => {
  await setupDatabase();
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/songs', requireAuth, songRoutes);
  app.use('/api/karaoke', karaokeRoutes);

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws/karaoke' });
  setupWebSockets(wss);

  const baseUrl = await new Promise<string>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as any;
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });

  const suffix = Date.now();
  const libDir = path.resolve(resolveDataDir(), `cal_lib_${suffix}`);
  const artistDir = path.join(libDir, 'Cal Artist');
  fs.mkdirSync(artistDir, { recursive: true });

  const audioPath = path.join(artistDir, 'Cal Artist - Sync Song.mp3');
  const lrcPath = path.join(artistDir, 'Cal Artist - Sync Song.lrc');
  const elrcPath = path.join(artistDir, 'Cal Artist - Sync Song.elrc.lrc');
  const originalLrc = '[00:10.00]Line one\n[00:20.00]Line two\n';
  const originalElrc = '[00:10.00]<00:10.00>Line <00:10.50>one\n';
  fs.writeFileSync(audioPath, Buffer.alloc(1024, 'a'));
  fs.writeFileSync(lrcPath, originalLrc, 'utf-8');
  fs.writeFileSync(elrcPath, originalElrc, 'utf-8');

  try {
    const pw = await bcrypt.hash('password123', 10);
    const now = new Date();
    const [host] = await db.insert(users).values({
      username: `cal_host_${suffix}`,
      password: pw,
      role: 'administrator',
      createdAt: now,
      updatedAt: now,
    }).returning();
    const token = jwt.sign({ id: host.id, username: host.username, role: 'administrator' }, TEST_SECRET, { expiresIn: '1h' });

    const [lib] = await db.insert(libraries).values({ name: `Cal Lib ${suffix}`, path: libDir }).returning();
    const [artist] = await db.insert(artists).values({ name: `Cal Artist ${suffix}` }).returning();
    const [song] = await db.insert(songs).values({
      libraryId: lib.id,
      artistId: artist.id,
      title: 'Sync Song',
      mainAudioPath: audioPath,
      duration: 120,
      variant: 'original',
      format: 'mp3',
      lrcOffset: 0,
      elrcOffset: 0,
      lyricOffset: 0,
    }).returning();

    const sessRes = await fetch(`${baseUrl}/api/karaoke/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ roomName: 'Calibration Room' }),
    });
    const sess = await sessRes.json();
    await fetch(`${baseUrl}/api/karaoke/sessions/${sess.id}/queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ songId: song.id }),
    });

    // Save calibrated LRC offset (+1500ms)
    const lrcOffset = calculateCalibratedOffsetMs(20.0, 18.5);
    const putLrc = await fetch(`${baseUrl}/api/songs/${song.id}/lyrics/offset`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ offset: lrcOffset, format: 'lrc', lrcOffset, elrcOffset: 0 }),
    });
    assert.equal(putLrc.status, 200);

    // Save calibrated eLRC offset (-800ms) independently
    const elrcOffset = calculateCalibratedOffsetMs(10.2, 11.0);
    const putElrc = await fetch(`${baseUrl}/api/songs/${song.id}/lyrics/offset`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ offset: elrcOffset, format: 'elrc', lrcOffset, elrcOffset }),
    });
    assert.equal(putElrc.status, 200);

    // Verify independent persistence via song endpoint
    const songRes = await fetch(`${baseUrl}/api/songs/${song.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const songData = await songRes.json();
    assert.equal(songData.lrcOffset, 1500);
    assert.equal(songData.elrcOffset, -800);

    // Verify LRC / eLRC source files on disk are completely untouched
    assert.equal(fs.readFileSync(lrcPath, 'utf-8'), originalLrc);
    assert.equal(fs.readFileSync(elrcPath, 'utf-8'), originalElrc);
  } finally {
    await new Promise<void>((resolve) => {
      wss.close(() => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    });
    fs.rmSync(libDir, { recursive: true, force: true });
  }
});
