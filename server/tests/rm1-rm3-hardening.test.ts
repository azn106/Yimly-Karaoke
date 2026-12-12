import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'http';
import fs from 'fs';
import path from 'path';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import cookieParser from 'cookie-parser';
import { WebSocket, WebSocketServer } from 'ws';
import { eq } from 'drizzle-orm';

import { getJwtSecret, getAuthCookieOptions, isHttpsRequest } from '../lib/auth-config.js';
import { resolveDataDir } from '../lib/paths.js';
import { db, sqlite, setupDatabase } from '../db/index.js';
import { users, libraries, artists, albums, songs, songArtists, sessions, queueItems, lyrics } from '../db/schema.js';
import { cleanupOrphanedRecords } from '../lib/artist-utils.js';
import { libraryWatcher } from '../lib/watcher.js';
import { requireAuth } from '../middleware/auth.js';
import libraryRoutes from '../routes/libraries.js';
import songRoutes from '../routes/songs.js';
import karaokeRoutes from '../routes/karaoke.js';
import { setupWebSockets, getRoomState } from '../ws/index.js';

const TEST_SECRET = process.env.JWT_SECRET || 'test-secret-key-123456';

let server: http.Server;
let wss: WebSocketServer;
let baseUrl: string;
let adminUserId: number;
let normalUserId: number;
let otherHostUserId: number;
let adminToken: string;
let normalToken: string;
let otherHostToken: string;
let testSongId: number;
let tempDirs: string[] = [];

test('RM1–RM3 Hardening Suite Setup', async () => {
  await setupDatabase();

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/libraries', libraryRoutes);
  app.use('/api/songs', requireAuth, songRoutes);
  app.use('/api/karaoke', karaokeRoutes);

  server = http.createServer(app);
  wss = new WebSocketServer({ server, path: '/ws/karaoke' });
  setupWebSockets(wss);

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as any;
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  const hashedPassword = await bcrypt.hash('pass123456', 10);
  const now = new Date();
  const suffix = Date.now();

  const [admin] = await db.insert(users).values({
    username: `rm_admin_${suffix}`,
    password: hashedPassword,
    role: 'administrator',
    createdAt: now,
    updatedAt: now,
  }).returning();
  adminUserId = admin.id;

  const [normal] = await db.insert(users).values({
    username: `rm_user_${suffix}`,
    password: hashedPassword,
    role: 'user',
    createdAt: now,
    updatedAt: now,
  }).returning();
  normalUserId = normal.id;

  const [otherHost] = await db.insert(users).values({
    username: `rm_other_host_${suffix}`,
    password: hashedPassword,
    role: 'user',
    createdAt: now,
    updatedAt: now,
  }).returning();
  otherHostUserId = otherHost.id;

  adminToken = jwt.sign({ id: adminUserId, username: admin.username, role: 'administrator' }, TEST_SECRET, { expiresIn: '1h' });
  normalToken = jwt.sign({ id: normalUserId, username: normal.username, role: 'user' }, TEST_SECRET, { expiresIn: '1h' });
  otherHostToken = jwt.sign({ id: otherHostUserId, username: otherHost.username, role: 'user' }, TEST_SECRET, { expiresIn: '1h' });

  const libPath = path.resolve(resolveDataDir(), `rm_lib_${suffix}`);
  const audioDir = path.join(libPath, 'Test Artist');
  fs.mkdirSync(audioDir, { recursive: true });
  tempDirs.push(libPath);

  const audioFile = path.join(audioDir, 'Test Artist - Calibration Test.mp3');
  fs.writeFileSync(audioFile, Buffer.alloc(1024, 'a'));

  const [lib] = await db.insert(libraries).values({ name: `RM Lib ${suffix}`, path: libPath }).returning();
  const [artist] = await db.insert(artists).values({ name: `Test Artist ${suffix}` }).returning();
  const [song] = await db.insert(songs).values({
    libraryId: lib.id,
    artistId: artist.id,
    title: 'Calibration Test',
    mainAudioPath: audioFile,
    duration: 180,
    variant: 'original',
    format: 'mp3',
    lrcOffset: 0,
    elrcOffset: 0,
    lyricOffset: 0,
  }).returning();
  testSongId = song.id;
});

test('RM1: getJwtSecret fails closed in production/non-test env when weak or missing', () => {
  const origEnv = process.env.NODE_ENV;
  const origSecret = process.env.JWT_SECRET;
  const origDataDir = process.env.DATA_DIR;

  try {
    process.env.NODE_ENV = 'production';
    delete process.env.DATA_DIR;

    delete process.env.JWT_SECRET;
    assert.throws(() => getJwtSecret(), /JWT_SECRET/);

    process.env.JWT_SECRET = 'yimly_super_secret_jwt_key_change_in_prod';
    assert.throws(() => getJwtSecret(), /JWT_SECRET/);

    process.env.JWT_SECRET = 'short';
    assert.throws(() => getJwtSecret(), /JWT_SECRET/);

    process.env.JWT_SECRET = 'a-very-strong-production-secret-key-at-least-32-chars';
    assert.equal(getJwtSecret(), 'a-very-strong-production-secret-key-at-least-32-chars');
  } finally {
    if (origEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origEnv;
    if (origSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = origSecret;
    if (origDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = origDataDir;
  }
});

test('RM1: adaptive auth cookies reflect HTTPS vs plain HTTP LAN requests', () => {
  const httpReq: any = { secure: false, headers: {} };
  assert.equal(isHttpsRequest(httpReq), false);
  const httpOpts = getAuthCookieOptions(httpReq, 3600000);
  assert.equal(httpOpts.httpOnly, true);
  assert.equal(httpOpts.secure, false);
  assert.equal(httpOpts.sameSite, 'lax');
  assert.equal((httpOpts as any).partitioned, undefined);

  const proxiedHttpsReq: any = { secure: false, headers: { 'x-forwarded-proto': 'https, http' } };
  assert.equal(isHttpsRequest(proxiedHttpsReq), true);
  const httpsOpts = getAuthCookieOptions(proxiedHttpsReq, 3600000);
  assert.equal(httpsOpts.httpOnly, true);
  assert.equal(httpsOpts.secure, true);
  assert.equal(httpsOpts.sameSite, 'none');
  assert.equal((httpsOpts as any).partitioned, true);
});

test('RM1: POST /api/libraries rejects sensitive system directories and data directory', async () => {
  for (const dangerousPath of ['/etc', '/proc', '/', '/var/log', resolveDataDir()]) {
    const res = await fetch(`${baseUrl}/api/libraries`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ name: 'Bad Lib', path: dangerousPath }),
    });
    assert.equal(res.status, 400, `Expected 400 for path ${dangerousPath}`);
  }

  const validDir = path.resolve(resolveDataDir(), '..', `valid_lib_${Date.now()}`);
  fs.mkdirSync(validDir, { recursive: true });
  tempDirs.push(validDir);

  const okRes = await fetch(`${baseUrl}/api/libraries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ name: 'Valid Lib', path: validDir }),
  });
  assert.equal(okRes.status, 200);
});

test('RM1: song lyric offset route enforces bounds and active room host ownership', async () => {
  // Out-of-bounds offset rejected
  const oobRes = await fetch(`${baseUrl}/api/songs/${testSongId}/lyrics/offset`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ offset: 75000, format: 'lrc' }),
  });
  assert.equal(oobRes.status, 400);

  // Non-host normal user cannot modify offset
  const forbiddenRes = await fetch(`${baseUrl}/api/songs/${testSongId}/lyrics/offset`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${normalToken}` },
    body: JSON.stringify({ offset: 500, format: 'lrc' }),
  });
  assert.equal(forbiddenRes.status, 403);

  // Host with active session NOT containing the song still gets 403
  const createSess = await fetch(`${baseUrl}/api/karaoke/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${otherHostToken}` },
    body: JSON.stringify({ roomName: 'Offset Auth Room' }),
  });
  assert.equal(createSess.status, 200);
  const sess = await createSess.json();

  const unrelatedSongRes = await fetch(`${baseUrl}/api/songs/${testSongId}/lyrics/offset`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${otherHostToken}` },
    body: JSON.stringify({ offset: 500, format: 'lrc' }),
  });
  assert.equal(unrelatedSongRes.status, 403);

  // Queue song into host's active room -> host is now authorized to update offset
  const qRes = await fetch(`${baseUrl}/api/karaoke/sessions/${sess.id}/queue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${otherHostToken}` },
    body: JSON.stringify({ songId: testSongId }),
  });
  assert.equal(qRes.status, 200);

  const okOffsetRes = await fetch(`${baseUrl}/api/songs/${testSongId}/lyrics/offset`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${otherHostToken}` },
    body: JSON.stringify({ offset: -750, format: 'elrc' }),
  });
  assert.equal(okOffsetRes.status, 200);
  const updated = await okOffsetRes.json();
  assert.equal(updated.elrcOffset, -750);
  assert.equal(updated.lrcOffset, 0);

  // Invalid NUL byte / empty LRC upload rejected
  const nulLrcRes = await fetch(`${baseUrl}/api/songs/${testSongId}/lrc`, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/plain', Authorization: `Bearer ${adminToken}` },
    body: '[00:01.00]Hello\0World',
  });
  assert.equal(nulLrcRes.status, 400);
});

test('RM2: cleanupOrphanedRecords deletes only unreferenced rows and returns real counts', async () => {
  const suffix = Date.now();
  const [orphanArtist] = await db.insert(artists).values({ name: `Orphan Artist ${suffix}` }).returning();
  const [keptArtist] = await db.insert(artists).values({ name: `Kept Artist ${suffix}` }).returning();
  const [orphanAlbum] = await db.insert(albums).values({ title: `Orphan Album ${suffix}`, artistId: orphanArtist.id }).returning();

  // Simulate a legacy unreferenced song_artists & lyrics row (from pre-FK DB) cleanly
  await sqlite.execute('PRAGMA foreign_keys = OFF;');
  let danglingSaId = 0;
  let danglingLrcId = 0;
  try {
    const [danglingSa] = await db.insert(songArtists).values({ songId: 9999999, artistId: orphanArtist.id, position: 0 }).returning();
    const [danglingLrc] = await db.insert(lyrics).values({ songId: 9999999, lrcPath: '/tmp/nonexistent.lrc' }).returning();
    danglingSaId = danglingSa.id;
    danglingLrcId = danglingLrc.id;
  } finally {
    await sqlite.execute('PRAGMA foreign_keys = ON;');
  }

  // Keep keptArtist referenced via a valid song
  const libs = await db.select().from(libraries).limit(1);
  const [keptSong] = await db.insert(songs).values({
    libraryId: libs[0].id,
    artistId: keptArtist.id,
    title: `Kept Song ${suffix}`,
    mainAudioPath: `/tmp/kept_${suffix}.mp3`,
    duration: 100,
    variant: 'original',
    format: 'mp3',
  }).returning();

  const counts = await cleanupOrphanedRecords();
  assert.ok(counts.deletedSongArtists >= 1);
  assert.ok(counts.deletedAlbums >= 1);
  assert.ok(counts.deletedArtists >= 1);

  assert.equal((await db.select().from(artists).where(eq(artists.id, orphanArtist.id))).length, 0);
  assert.equal((await db.select().from(albums).where(eq(albums.id, orphanAlbum.id))).length, 0);
  assert.equal((await db.select().from(songArtists).where(eq(songArtists.id, danglingSaId))).length, 0);
  assert.equal((await db.select().from(lyrics).where(eq(lyrics.id, danglingLrcId))).length, 0);
  assert.equal((await db.select().from(artists).where(eq(artists.id, keptArtist.id))).length, 1);

  await db.delete(songs).where(eq(songs.id, keptSong.id));
  await db.delete(artists).where(eq(artists.id, keptArtist.id));
});

test('RM3: WS rejects hardcoded fallback secret, enforces isHost intent, and validates SONG_CHANGED', async () => {
  const sessRes = await fetch(`${baseUrl}/api/karaoke/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ roomName: 'WS Security Room' }),
  });
  assert.equal(sessRes.status, 200);
  const sess = await sessRes.json();

  // 1. Token signed with old hardcoded fallback secret must not grant host privileges
  const forgedToken = jwt.sign({ id: adminUserId, username: 'admin', role: 'administrator' }, 'fallback_secret_for_dev');
  const forgedWs = new WebSocket(`${baseUrl.replace('http', 'ws')}/ws/karaoke?sessionId=${sess.id}&isHost=true&token=${forgedToken}`);
  await new Promise<void>((resolve, reject) => {
    forgedWs.on('open', () => resolve());
    forgedWs.on('error', reject);
  });
  forgedWs.send(JSON.stringify({
    type: 'SONG_CHANGED',
    payload: { songId: testSongId, queueItemId: null },
  }));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(getRoomState(sess.id)?.currentSongId ?? null, null, 'Token signed with fallback secret must not change room song');
  forgedWs.close();

  // 2. Admin connected with isHost=false cannot send host control messages or corrupt SONG_CHANGED
  const nonHostAdminWs = new WebSocket(`${baseUrl.replace('http', 'ws')}/ws/karaoke?sessionId=${sess.id}&isHost=false&token=${adminToken}`);
  await new Promise<void>((resolve, reject) => {
    nonHostAdminWs.on('open', () => resolve());
    nonHostAdminWs.on('error', reject);
  });

  nonHostAdminWs.send(JSON.stringify({
    type: 'SONG_CHANGED',
    payload: { songId: testSongId, queueItemId: null },
  }));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(getRoomState(sess.id)?.currentSongId ?? null, null, 'Non-host admin socket must not change room song');
  nonHostAdminWs.close();

  // 3. Real host socket cannot load a nonexistent songId
  const hostWs = new WebSocket(`${baseUrl.replace('http', 'ws')}/ws/karaoke?sessionId=${sess.id}&isHost=true&token=${adminToken}`);
  await new Promise<void>((resolve, reject) => {
    hostWs.on('open', () => resolve());
    hostWs.on('error', reject);
  });

  hostWs.send(JSON.stringify({
    type: 'SONG_CHANGED',
    payload: { songId: 99999999, queueItemId: null },
  }));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(getRoomState(sess.id)?.currentSongId ?? null, null, 'Nonexistent songId must not be loaded into room state');
  hostWs.close();
});

test('RM3.2: Administrator connecting as guest is not counted as active room host', async () => {
  const sessRes = await fetch(`${baseUrl}/api/karaoke/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ roomName: 'RM3.2 Host Role Test' }),
  });
  assert.equal(sessRes.status, 200);
  const sess = await sessRes.json();

  const { hasActiveHostConnection, getOrCreateRoom } = await import('../ws/index.js');
  const room = await getOrCreateRoom(sess.id);

  const adminGuestWs = new WebSocket(`${baseUrl.replace('http', 'ws')}/ws/karaoke?sessionId=${sess.id}&isHost=false&token=${adminToken}`);
  await new Promise<void>((resolve, reject) => {
    adminGuestWs.on('open', () => resolve());
    adminGuestWs.on('error', reject);
  });

  await new Promise((r) => setTimeout(r, 60));

  assert.equal(hasActiveHostConnection(room, sess.hostId), false, 'An administrator connected as a guest must not be counted as an active room host');

  adminGuestWs.close();
  await new Promise((r) => setTimeout(r, 60));
});

test('RM1–RM3 Hardening Suite Teardown', async () => {
  await libraryWatcher.stopAll?.();
  await new Promise<void>((resolve) => {
    for (const client of wss.clients) {
      try { client.terminate(); } catch {}
    }
    wss.close(() => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  });
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
