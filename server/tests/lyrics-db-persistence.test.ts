import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';

const testDataDir = path.resolve(process.cwd(), 'data/test_lyrics_db_persistence');
if (fs.existsSync(testDataDir)) {
  fs.rmSync(testDataDir, { recursive: true, force: true });
}
fs.mkdirSync(testDataDir, { recursive: true });
process.env.DATA_DIR = testDataDir;
process.env.NODE_ENV = 'test';

const JWT_SECRET = process.env.JWT_SECRET || 'yimly_deterministic_test_jwt_secret_ci_only_32_bytes_safe';
process.env.JWT_SECRET = JWT_SECRET;

const dbModule = await import('../db/index.js');
await dbModule.setupDatabase();

const { users, libraries, artists, songs, lyrics } = await import('../db/schema.js');
const {
  upsertSongLyricsFormat,
  clearSongLyricsFormat,
} = await import('../lib/lyrics-persistence.js');
const {
  importSingleLrcFile,
  removeSingleFile,
  reconcileDuplicateSongs,
} = await import('../lib/scanner.js');

const SAMPLE_LRC = `[00:10.00]Closing time, open all the doors
[00:15.50]And let you out into the world
[00:21.00]Closing time, turn all of the lights on`;

const SAMPLE_LRC_ALT = `[00:10.00]Custom user LRC line one
[00:15.50]Custom user LRC line two`;

const SAMPLE_ELRC = `[00:09.50] <00:10.00>Clo <00:10.60>sing <00:11.20>time <00:12.00>open <00:13.00>doors
[00:14.50] <00:15.00>And <00:15.70>let <00:16.40>you <00:17.10>out <00:18.00>world`;

const SAMPLE_ELRC_ALT = `[00:04.50] <00:05.00>Custom <00:05.50>user <00:06.00>eLRC`;

const SAMPLE_YRC = `[10000,4000](10000,600,0)Clo(10600,600,0)sing (11200,800,0)time (12000,1000,0)o(13000,500,0)pen (13500,500,0)doors
[15000,4000](15000,700,0)And (15700,700,0)let (16400,700,0)you (17100,900,0)out (18000,1000,0)world
[20000,4000](20000,800,0)Turn (20800,800,0)all (21600,800,0)of (22400,800,0)the (23200,800,0)lights
[25000,4000](25000,800,0)O(25800,800,0)ver (26600,800,0)ev(27400,800,0)ery (28200,800,0)boy`;

function jsonResponse(data: any, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('Lyrics Database Persistence & Integrity Regression Suite', async (t) => {
  const originalFetch = globalThis.fetch;

  const hashedPassword = await bcrypt.hash('password123', 10);
  const now = new Date();
  const [adminUser] = await dbModule.db.insert(users).values({
    username: 'lyrics_db_tester',
    password: hashedPassword,
    role: 'administrator',
    createdAt: now,
    updatedAt: now,
  }).returning();
  const token = jwt.sign({ id: adminUser.id, username: adminUser.username, role: adminUser.role }, JWT_SECRET);

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  const songsRoutes = (await import('../routes/songs.js')).default;
  app.use('/api/songs', songsRoutes);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address() as any;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const libDir = path.join(testDataDir, 'music_lib');
  fs.mkdirSync(libDir, { recursive: true });
  const [lib] = await dbModule.db.insert(libraries).values({
    name: 'DB Persistence Test Library',
    path: libDir,
    lastScan: now,
  }).returning();
  const [artistRow] = await dbModule.db.insert(artists).values({ name: 'Semisonic' }).returning();

  let songCounter = 0;
  async function createTestSong(titleSuffix: string) {
    songCounter++;
    const title = `Track ${songCounter} ${titleSuffix}`;
    const audioPath = path.join(libDir, `${title}.mp3`);
    fs.writeFileSync(audioPath, 'dummy-mp3-bytes');
    const [songRow] = await dbModule.db.insert(songs).values({
      libraryId: lib.id,
      artistId: artistRow.id,
      title,
      mainAudioPath: audioPath,
      duration: 274,
      variant: 'original',
    }).returning();
    return {
      song: songRow,
      audioPath,
      lrcPath: path.join(libDir, `${title}.lrc`),
      elrcPath: path.join(libDir, `${title}.elrc.lrc`),
    };
  }

  t.after(async () => {
    globalThis.fetch = originalFetch;
    server.close();
    if (fs.existsSync(testDataDir)) {
      fs.rmSync(testDataDir, { recursive: true, force: true });
    }
  });

  await t.test('1. Schema enforces unique index on lyrics.song_id and rejects duplicate inserts', async () => {
    const idxInfo = await dbModule.sqlite.execute('PRAGMA index_list(lyrics);');
    const uniqueIdx = idxInfo.rows.find((r: any) => r.name === 'lyrics_song_id_unique');
    assert.ok(uniqueIdx, 'lyrics_song_id_unique index must exist');
    assert.strictEqual(Number((uniqueIdx as any).unique), 1, 'lyrics_song_id_unique must be a UNIQUE index');

    const { song, lrcPath } = await createTestSong('UniqueCheck');
    await upsertSongLyricsFormat(song.id, 'lrc', lrcPath);

    await assert.rejects(
      () => dbModule.db.insert(lyrics).values({ songId: song.id, lrcPath: '/dup.lrc', elrcPath: null }),
      (err: any) => /UNIQUE constraint failed|SQLITE_CONSTRAINT/i.test(String(err?.cause?.message || err?.message || err))
    );
  });

  await t.test('2. Concurrent first-time upsertSongLyricsFormat (LRC + eLRC) creates 1 row preserving both paths', async () => {
    const { song, lrcPath, elrcPath } = await createTestSong('ConcurrentUpsert');
    fs.writeFileSync(lrcPath, SAMPLE_LRC);
    fs.writeFileSync(elrcPath, SAMPLE_ELRC);

    await Promise.all([
      upsertSongLyricsFormat(song.id, 'lrc', lrcPath),
      upsertSongLyricsFormat(song.id, 'elrc', elrcPath),
    ]);

    const rows = await dbModule.db.select().from(lyrics).where(eq(lyrics.songId, song.id));
    assert.strictEqual(rows.length, 1, 'Concurrent first-time writes must produce exactly one lyrics row');
    assert.strictEqual(rows[0].lrcPath, lrcPath);
    assert.strictEqual(rows[0].elrcPath, elrcPath);
  });

  await t.test('3. Concurrent Fetch LRC & Fetch eLRC HTTP requests succeed together and produce 1 row with both paths', async () => {
    const { song, lrcPath, elrcPath } = await createTestSong('ConcurrentHttpFetch');

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(baseUrl)) return originalFetch(input, init);
      if (url.startsWith('https://lrclib.net/api/get')) {
        await new Promise((r) => setTimeout(r, 40));
        return jsonResponse({
          id: 296096,
          trackName: song.title,
          artistName: 'Semisonic',
          duration: 274,
          instrumental: false,
          syncedLyrics: SAMPLE_LRC,
        });
      }
      if (url.includes('interface.music.163.com/eapi/search/song/list/page')) {
        await new Promise((r) => setTimeout(r, 25));
        return jsonResponse({
          code: 200,
          data: {
            resources: [{
              baseInfo: {
                simpleSongData: { id: 88801, name: song.title, ar: [{ name: 'Semisonic' }], dt: 274000 },
              },
            }],
          },
        });
      }
      if (url.includes('interface.music.163.com/eapi/song/lyric/v1')) {
        return jsonResponse({
          code: 200,
          yrc: { lyric: SAMPLE_YRC },
          // Deliberately omit LRC from NetEase so LRC pipeline proceeds independently to LRCLIB
        });
      }
      return jsonResponse({ code: 200, data: { resources: [], info: [], lists: [] }, request: { data: { body: { item_song: [] } } } });
    }) as typeof fetch;

    const [resLrc, resElrc] = await Promise.all([
      originalFetch(`${baseUrl}/api/songs/${song.id}/lyrics/refetch?format=lrc`, {
        method: 'POST',
        headers: { Cookie: `yimly_token=${token}` },
      }),
      originalFetch(`${baseUrl}/api/songs/${song.id}/lyrics/refetch?format=elrc`, {
        method: 'POST',
        headers: { Cookie: `yimly_token=${token}` },
      }),
    ]);

    assert.strictEqual(resLrc.status, 200, 'Concurrent LRC fetch must be allowed');
    assert.strictEqual(resElrc.status, 200, 'Concurrent eLRC fetch must be allowed');
    const bodyLrc: any = await resLrc.json();
    const bodyElrc: any = await resElrc.json();
    assert.strictEqual(bodyLrc.success, true);
    assert.strictEqual(bodyLrc.savedLrc, true);
    assert.strictEqual(bodyElrc.success, true);
    assert.strictEqual(bodyElrc.savedElrc, true);

    const rows = await dbModule.db.select().from(lyrics).where(eq(lyrics.songId, song.id));
    assert.strictEqual(rows.length, 1, 'Concurrent HTTP LRC + eLRC fetches must persist 1 row');
    assert.strictEqual(rows[0].lrcPath, lrcPath);
    assert.strictEqual(rows[0].elrcPath, elrcPath);
    assert.ok(fs.existsSync(lrcPath));
    assert.ok(fs.existsSync(elrcPath));
  });

  await t.test('4. Duplicate same-format concurrent Fetch LRC or Fetch eLRC is blocked with 409', async () => {
    const { song } = await createTestSong('DuplicateLock');

    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let firstEntered = false;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(baseUrl)) return originalFetch(input, init);
      if (!firstEntered) {
        firstEntered = true;
        await gate;
      }
      return jsonResponse({ code: 200, data: { resources: [], info: [], lists: [] }, request: { data: { body: { item_song: [] } } } });
    }) as typeof fetch;

    // Duplicate LRC fetch lock
    const p1Lrc = originalFetch(`${baseUrl}/api/songs/${song.id}/lyrics/refetch?format=lrc`, {
      method: 'POST',
      headers: { Cookie: `yimly_token=${token}` },
    });
    await new Promise((r) => setTimeout(r, 30));
    const p2Lrc = await originalFetch(`${baseUrl}/api/songs/${song.id}/lyrics/refetch?format=lrc`, {
      method: 'POST',
      headers: { Cookie: `yimly_token=${token}` },
    });
    assert.strictEqual(p2Lrc.status, 409, 'Duplicate concurrent Fetch LRC must return 409');
    releaseFirst();
    await p1Lrc;

    // Duplicate eLRC fetch lock
    firstEntered = false;
    let releaseElrc!: () => void;
    const elrcGate = new Promise<void>((resolve) => { releaseElrc = resolve; });
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(baseUrl)) return originalFetch(input, init);
      if (!firstEntered) {
        firstEntered = true;
        await elrcGate;
      }
      return jsonResponse({ code: 200, data: { resources: [], info: [], lists: [] }, request: { data: { body: { item_song: [] } } } });
    }) as typeof fetch;

    const p1Elrc = originalFetch(`${baseUrl}/api/songs/${song.id}/lyrics/refetch?format=elrc`, {
      method: 'POST',
      headers: { Cookie: `yimly_token=${token}` },
    });
    await new Promise((r) => setTimeout(r, 30));
    const p2Elrc = await originalFetch(`${baseUrl}/api/songs/${song.id}/lyrics/refetch?format=elrc`, {
      method: 'POST',
      headers: { Cookie: `yimly_token=${token}` },
    });
    assert.strictEqual(p2Elrc.status, 409, 'Duplicate concurrent Fetch eLRC must return 409');
    releaseElrc();
    await p1Elrc;
  });

  await t.test('5. Save LRC/eLRC validates strictly and preserves the other format on the single row', async () => {
    const { song, lrcPath, elrcPath } = await createTestSong('SaveIsolation');

    // Reject saving standard LRC or plain text into eLRC
    const badElrcSave = await originalFetch(`${baseUrl}/api/songs/${song.id}/lrc?format=elrc`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Cookie: `yimly_token=${token}` },
      body: SAMPLE_LRC,
    });
    assert.strictEqual(badElrcSave.status, 400, 'Ordinary LRC must be rejected when saving as eLRC');
    assert.strictEqual(fs.existsSync(elrcPath), false);

    // Reject saving eLRC word-tags or plain text into LRC
    const badLrcSave = await originalFetch(`${baseUrl}/api/songs/${song.id}/lrc?format=lrc`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Cookie: `yimly_token=${token}` },
      body: SAMPLE_ELRC,
    });
    assert.strictEqual(badLrcSave.status, 400, 'Word-synced eLRC must be rejected when saving as standard LRC');
    assert.strictEqual(fs.existsSync(lrcPath), false);

    // Save valid LRC
    const saveLrc = await originalFetch(`${baseUrl}/api/songs/${song.id}/lrc?format=lrc`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Cookie: `yimly_token=${token}` },
      body: SAMPLE_LRC,
    });
    assert.strictEqual(saveLrc.status, 200);
    const saveLrcBody: any = await saveLrc.json();
    assert.strictEqual(saveLrcBody.hasLrc, true);
    assert.strictEqual(saveLrcBody.hasElrc, false);

    // Save valid eLRC -> must preserve LRC
    const saveElrc = await originalFetch(`${baseUrl}/api/songs/${song.id}/lrc?format=elrc`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Cookie: `yimly_token=${token}` },
      body: SAMPLE_ELRC,
    });
    assert.strictEqual(saveElrc.status, 200);
    const saveElrcBody: any = await saveElrc.json();
    assert.strictEqual(saveElrcBody.hasLrc, true);
    assert.strictEqual(saveElrcBody.hasElrc, true);

    // Update LRC -> must preserve eLRC
    const updateLrc = await originalFetch(`${baseUrl}/api/songs/${song.id}/lrc?format=lrc`, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/plain', Cookie: `yimly_token=${token}` },
      body: SAMPLE_LRC_ALT,
    });
    assert.strictEqual(updateLrc.status, 200);
    const rowsAfterLrcUpdate = await dbModule.db.select().from(lyrics).where(eq(lyrics.songId, song.id));
    assert.strictEqual(rowsAfterLrcUpdate.length, 1);
    assert.strictEqual(rowsAfterLrcUpdate[0].lrcPath, lrcPath);
    assert.strictEqual(rowsAfterLrcUpdate[0].elrcPath, elrcPath);
    assert.strictEqual(fs.readFileSync(lrcPath, 'utf-8'), SAMPLE_LRC_ALT);
    assert.strictEqual(fs.readFileSync(elrcPath, 'utf-8'), SAMPLE_ELRC);

    // Update eLRC -> must preserve LRC
    const updateElrc = await originalFetch(`${baseUrl}/api/songs/${song.id}/lrc?format=elrc`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'text/plain', Cookie: `yimly_token=${token}` },
      body: SAMPLE_ELRC_ALT,
    });
    assert.strictEqual(updateElrc.status, 200);
    assert.strictEqual(fs.readFileSync(elrcPath, 'utf-8'), SAMPLE_ELRC_ALT);
    assert.strictEqual(fs.readFileSync(lrcPath, 'utf-8'), SAMPLE_LRC_ALT);
  });

  await t.test('6. Delete LRC preserves eLRC; Delete eLRC preserves LRC; deleting last format removes DB row', async () => {
    const { song, lrcPath, elrcPath } = await createTestSong('DeleteIsolation');
    fs.writeFileSync(lrcPath, SAMPLE_LRC);
    fs.writeFileSync(elrcPath, SAMPLE_ELRC);
    await upsertSongLyricsFormat(song.id, 'lrc', lrcPath);
    await upsertSongLyricsFormat(song.id, 'elrc', elrcPath);

    // Delete LRC only
    const delLrc = await originalFetch(`${baseUrl}/api/songs/${song.id}/lrc?format=lrc`, {
      method: 'DELETE',
      headers: { Cookie: `yimly_token=${token}` },
    });
    assert.strictEqual(delLrc.status, 200);
    const delLrcBody: any = await delLrc.json();
    assert.strictEqual(delLrcBody.hasLrc, false);
    assert.strictEqual(delLrcBody.hasElrc, true);
    assert.strictEqual(fs.existsSync(lrcPath), false);
    assert.strictEqual(fs.existsSync(elrcPath), true);

    const midRows = await dbModule.db.select().from(lyrics).where(eq(lyrics.songId, song.id));
    assert.strictEqual(midRows.length, 1);
    assert.strictEqual(midRows[0].elrcPath, elrcPath);
    assert.ok(!midRows[0].lrcPath);

    // Delete last remaining format (eLRC) -> row must be removed
    const delElrc = await originalFetch(`${baseUrl}/api/songs/${song.id}/lrc?format=elrc`, {
      method: 'DELETE',
      headers: { Cookie: `yimly_token=${token}` },
    });
    assert.strictEqual(delElrc.status, 200);
    const delElrcBody: any = await delElrc.json();
    assert.strictEqual(delElrcBody.hasLrc, false);
    assert.strictEqual(delElrcBody.hasElrc, false);
    assert.strictEqual(fs.existsSync(elrcPath), false);

    const endRows = await dbModule.db.select().from(lyrics).where(eq(lyrics.songId, song.id));
    assert.strictEqual(endRows.length, 0, 'Deleting the last remaining format must delete the lyrics row');

    // Now test opposite order: start with both -> delete eLRC first -> preserves LRC -> delete LRC -> removes row
    fs.writeFileSync(lrcPath, SAMPLE_LRC);
    fs.writeFileSync(elrcPath, SAMPLE_ELRC);
    await upsertSongLyricsFormat(song.id, 'lrc', lrcPath);
    await upsertSongLyricsFormat(song.id, 'elrc', elrcPath);

    const delElrcFirst = await originalFetch(`${baseUrl}/api/songs/${song.id}/lrc?format=elrc`, {
      method: 'DELETE',
      headers: { Cookie: `yimly_token=${token}` },
    });
    assert.strictEqual(delElrcFirst.status, 200);
    const bodyElrcFirst: any = await delElrcFirst.json();
    assert.strictEqual(bodyElrcFirst.hasLrc, true);
    assert.strictEqual(bodyElrcFirst.hasElrc, false);
    assert.strictEqual(fs.existsSync(lrcPath), true);
    assert.strictEqual(fs.existsSync(elrcPath), false);

    const afterElrcRows = await dbModule.db.select().from(lyrics).where(eq(lyrics.songId, song.id));
    assert.strictEqual(afterElrcRows.length, 1);
    assert.strictEqual(afterElrcRows[0].lrcPath, lrcPath);
    assert.strictEqual(afterElrcRows[0].elrcPath, null);

    await clearSongLyricsFormat(song.id, 'lrc');
    const emptyRows = await dbModule.db.select().from(lyrics).where(eq(lyrics.songId, song.id));
    assert.strictEqual(emptyRows.length, 0);
  });

  await t.test('7. Failed explicit Fetch LRC / Fetch eLRC returns success=false while preserving existing valid sidecars and DB paths', async () => {
    const { song, lrcPath, elrcPath } = await createTestSong('FailedFetchPreserve');
    fs.writeFileSync(lrcPath, SAMPLE_LRC_ALT);
    fs.writeFileSync(elrcPath, SAMPLE_ELRC_ALT);
    await upsertSongLyricsFormat(song.id, 'lrc', lrcPath);
    await upsertSongLyricsFormat(song.id, 'elrc', elrcPath);

    // All providers return nothing (only LRCLIB returns standard LRC, which Fetch eLRC must reject!)
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(baseUrl)) return originalFetch(input, init);
      if (url.startsWith('https://lrclib.net/api/get')) {
        return jsonResponse({ message: 'Not found' }, 404);
      }
      return jsonResponse({ code: 200, data: { resources: [], info: [], lists: [] }, request: { data: { body: { item_song: [] } } } });
    }) as typeof fetch;

    const failedLrc = await originalFetch(`${baseUrl}/api/songs/${song.id}/lyrics/refetch?format=lrc`, {
      method: 'POST',
      headers: { Cookie: `yimly_token=${token}` },
    });
    assert.strictEqual(failedLrc.status, 200);
    const failedLrcBody: any = await failedLrc.json();
    assert.strictEqual(failedLrcBody.success, false, 'Failed Fetch LRC must report success=false even if an old .lrc existed');
    assert.strictEqual(failedLrcBody.found, false);
    assert.strictEqual(failedLrcBody.savedLrc, false);
    assert.strictEqual(failedLrcBody.hasLrc, true);
    assert.strictEqual(failedLrcBody.hasElrc, true);
    assert.strictEqual(fs.readFileSync(lrcPath, 'utf-8'), SAMPLE_LRC_ALT, 'Existing valid .lrc must stay intact');

    // Now have LRCLIB return ordinary LRC during an explicit Fetch eLRC -> must NOT count as eLRC and must return success=false
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(baseUrl)) return originalFetch(input, init);
      if (url.startsWith('https://lrclib.net/api/get')) {
        return jsonResponse({
          id: 296096,
          trackName: song.title,
          artistName: 'Semisonic',
          duration: 274,
          instrumental: false,
          syncedLyrics: SAMPLE_LRC,
        });
      }
      return jsonResponse({ code: 200, data: { resources: [], info: [], lists: [] }, request: { data: { body: { item_song: [] } } } });
    }) as typeof fetch;

    const failedElrc = await originalFetch(`${baseUrl}/api/songs/${song.id}/lyrics/refetch?format=elrc`, {
      method: 'POST',
      headers: { Cookie: `yimly_token=${token}` },
    });
    assert.strictEqual(failedElrc.status, 200);
    const failedElrcBody: any = await failedElrc.json();
    assert.strictEqual(failedElrcBody.success, false, 'Failed Fetch eLRC must report success=false');
    assert.strictEqual(failedElrcBody.found, false);
    assert.strictEqual(failedElrcBody.savedElrc, false);
    assert.strictEqual(failedElrcBody.hasElrc, true);
    assert.strictEqual(fs.readFileSync(elrcPath, 'utf-8'), SAMPLE_ELRC_ALT, 'Existing valid .elrc.lrc must stay intact');

    const rows = await dbModule.db.select().from(lyrics).where(eq(lyrics.songId, song.id));
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].lrcPath, lrcPath);
    assert.strictEqual(rows[0].elrcPath, elrcPath);
  });

  await t.test('8. Scanner incremental import/remove and song deduplication preserve single lyrics row and reject invalid eLRC', async () => {
    const { song, lrcPath, elrcPath } = await createTestSong('ScannerSingleRow');
    const invalidElrcPath = elrcPath;
    // Ordinary LRC saved into .elrc.lrc must NOT be imported as eLRC
    fs.writeFileSync(invalidElrcPath, SAMPLE_LRC);
    const importedBadElrc = await importSingleLrcFile(lib.id, invalidElrcPath);
    assert.strictEqual(importedBadElrc, false, 'Scanner must reject .elrc.lrc containing only ordinary LRC');

    fs.writeFileSync(lrcPath, SAMPLE_LRC);
    fs.writeFileSync(elrcPath, SAMPLE_ELRC);
    assert.strictEqual(await importSingleLrcFile(lib.id, lrcPath), true);
    assert.strictEqual(await importSingleLrcFile(lib.id, elrcPath), true);

    const rowsBoth = await dbModule.db.select().from(lyrics).where(eq(lyrics.songId, song.id));
    assert.strictEqual(rowsBoth.length, 1);
    assert.strictEqual(rowsBoth[0].lrcPath, lrcPath);
    assert.strictEqual(rowsBoth[0].elrcPath, elrcPath);

    // Removing only .lrc via scanner preserves .elrc.lrc on the row
    await removeSingleFile(lib.id, lrcPath);
    const rowsAfterLrcRm = await dbModule.db.select().from(lyrics).where(eq(lyrics.songId, song.id));
    assert.strictEqual(rowsAfterLrcRm.length, 1);
    assert.strictEqual(rowsAfterLrcRm[0].lrcPath, '');
    assert.strictEqual(rowsAfterLrcRm[0].elrcPath, elrcPath);

    // Removing .elrc.lrc too removes the empty row
    await removeSingleFile(lib.id, elrcPath);
    const rowsAfterAllRm = await dbModule.db.select().from(lyrics).where(eq(lyrics.songId, song.id));
    assert.strictEqual(rowsAfterAllRm.length, 0);

    // Test reconcileDuplicateSongs merging LRC from dup song and eLRC from primary song cleanly
    const dupAudio = path.join(libDir, `${song.title} (Instrumental).mp3`);
    fs.writeFileSync(dupAudio, 'inst');
    const [dupSong] = await dbModule.db.insert(songs).values({
      libraryId: lib.id,
      artistId: artistRow.id,
      title: song.title,
      instrumentalAudioPath: dupAudio,
      duration: 274,
      variant: 'instrumental',
    }).returning();
    await upsertSongLyricsFormat(song.id, 'elrc', elrcPath);
    await upsertSongLyricsFormat(dupSong.id, 'lrc', lrcPath);

    const merged = await reconcileDuplicateSongs(lib.id, song.title);
    assert.strictEqual(merged, 1);
    const consolidatedLyrics = await dbModule.db.select().from(lyrics).where(eq(lyrics.songId, song.id));
    assert.strictEqual(consolidatedLyrics.length, 1);
    assert.strictEqual(consolidatedLyrics[0].lrcPath, lrcPath);
    assert.strictEqual(consolidatedLyrics[0].elrcPath, elrcPath);
  });

  await t.test('9. Pre-0011 migration reconciles legacy duplicate lyrics rows without losing paths or deleting sidecar files', async () => {
    const { createClient } = await import('@libsql/client');
    const migDir = path.join(testDataDir, 'legacy_dup_migration');
    fs.mkdirSync(migDir, { recursive: true });
    const migDbPath = path.join(migDir, 'yimly.db');
    const rawSqlite = createClient({ url: `file:${migDbPath}` });

    // Build real sidecar files on disk so validation + non-deletion can be verified
    const sidecarDir = path.join(migDir, 'sidecars');
    fs.mkdirSync(sidecarDir, { recursive: true });
    const validLrcA = path.join(sidecarDir, 'SongA.lrc');
    const validElrcA = path.join(sidecarDir, 'SongA.elrc.lrc');
    const invalidLrcB = path.join(sidecarDir, 'SongB_corrupt.lrc');
    const validLrcB = path.join(sidecarDir, 'SongB_good.lrc');
    const validElrcB = path.join(sidecarDir, 'SongB.elrc.lrc');

    fs.writeFileSync(validLrcA, SAMPLE_LRC);
    fs.writeFileSync(validElrcA, SAMPLE_ELRC);
    fs.writeFileSync(invalidLrcB, '   '); // invalid/empty on disk
    fs.writeFileSync(validLrcB, SAMPLE_LRC_ALT);
    fs.writeFileSync(validElrcB, SAMPLE_ELRC_ALT);

    // Seed pre-0011 schema (at migration 0009, without lyrics_song_id_unique)
    await rawSqlite.execute('CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric);');
    const migTimestamps = [
      1787360339586, 1787360524936, 1787360595346, 1787370000000, 1787395719808,
      1787400000000, 1787410000000, 1791664950816, 1791910000000, 1792000000000,
    ];
    for (let i = 0; i < migTimestamps.length; i++) {
      await rawSqlite.execute(`INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('h${i}', ${migTimestamps[i]});`);
    }

    await rawSqlite.execute('CREATE TABLE libraries (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, name text NOT NULL, path text NOT NULL, last_scan integer);');
    await rawSqlite.execute('CREATE TABLE artists (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, name text NOT NULL, artwork_path text, artwork_source text, artwork_source_url text, artwork_verified integer DEFAULT 0, musicbrainz_id text);');
    await rawSqlite.execute('CREATE TABLE albums (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, artist_id integer NOT NULL, title text NOT NULL, year integer, artwork_path text);');
    await rawSqlite.execute('CREATE TABLE users (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, username text NOT NULL, password text NOT NULL, role text DEFAULT "user" NOT NULL, created_at integer NOT NULL, updated_at integer NOT NULL);');
    await rawSqlite.execute('CREATE TABLE sessions (id text PRIMARY KEY NOT NULL, room_code text NOT NULL, host_id integer NOT NULL, host_device text NOT NULL, status text DEFAULT "active" NOT NULL, lyric_settings text, created_at integer NOT NULL, updated_at integer NOT NULL);');
    await rawSqlite.execute('CREATE TABLE controllers (id text PRIMARY KEY NOT NULL, session_id text NOT NULL, user_id integer, guest_name text, device text NOT NULL, connection_state text DEFAULT "connected" NOT NULL, last_seen_time integer NOT NULL);');
    await rawSqlite.execute('CREATE TABLE songs (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, library_id integer NOT NULL, artist_id integer NOT NULL, album_id integer, title text NOT NULL, main_audio_path text, instrumental_audio_path text, duration integer, track_number integer, disc_number integer, genre text, year integer, variant text DEFAULT "original" NOT NULL, file_size integer, format text, artwork_path text, lrc_offset integer DEFAULT 0 NOT NULL, elrc_offset integer DEFAULT 0 NOT NULL, lyric_offset integer DEFAULT 0 NOT NULL);');
    await rawSqlite.execute('CREATE TABLE lyrics (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, song_id integer NOT NULL, lrc_path text, elrc_path text, FOREIGN KEY (song_id) REFERENCES songs(id) ON DELETE CASCADE);');
    await rawSqlite.execute('CREATE TABLE song_artists (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, song_id integer NOT NULL, artist_id integer NOT NULL, position integer DEFAULT 0 NOT NULL);');
    await rawSqlite.execute('CREATE TABLE queue_items (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, session_id text NOT NULL, song_id integer, user_id integer, guest_name text, controller_id text, added_at integer NOT NULL, position integer NOT NULL, status text DEFAULT "pending" NOT NULL, temp_title text, temp_artist text, temp_artwork_url text, download_job_id text, download_track_id text, download_status text);');
    await rawSqlite.execute('CREATE TABLE playlists (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, user_id integer NOT NULL, name text NOT NULL, description text, is_public integer DEFAULT 0 NOT NULL, cover_path text, source_type text, source_id text, created_at integer NOT NULL, updated_at integer NOT NULL);');
    await rawSqlite.execute('CREATE TABLE playlist_songs (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, playlist_id integer NOT NULL, song_id integer NOT NULL, position integer DEFAULT 0 NOT NULL, added_at integer NOT NULL);');
    await rawSqlite.execute('CREATE TABLE playlist_shares (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, playlist_id integer NOT NULL, user_id integer NOT NULL, permission text DEFAULT "view" NOT NULL, created_at integer NOT NULL);');
    await rawSqlite.execute('CREATE TABLE favorites (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, user_id integer NOT NULL, song_id integer NOT NULL, created_at integer NOT NULL);');
    await rawSqlite.execute('CREATE TABLE settings (key text PRIMARY KEY NOT NULL, value text NOT NULL);');
    await rawSqlite.execute('CREATE TABLE download_jobs (id text PRIMARY KEY NOT NULL, playlist_name text, playlist_id integer, user_id integer, type text DEFAULT "playlist" NOT NULL, status text DEFAULT "queued" NOT NULL, library_id integer, library_path text NOT NULL, format text DEFAULT "mp3" NOT NULL, quality text DEFAULT "320k" NOT NULL, embed_metadata integer DEFAULT 1 NOT NULL, embed_artwork integer DEFAULT 1 NOT NULL, download_lyrics integer DEFAULT 1 NOT NULL, lyrics_providers text, folder_structure text DEFAULT "artist/album" NOT NULL, playlist_folder integer DEFAULT 0 NOT NULL, total_count integer DEFAULT 0 NOT NULL, completed_count integer DEFAULT 0 NOT NULL, failed_count integer DEFAULT 0 NOT NULL, created_at integer NOT NULL, updated_at integer NOT NULL);');
    await rawSqlite.execute('CREATE TABLE download_track_jobs (id text PRIMARY KEY NOT NULL, job_id text NOT NULL, title text NOT NULL, artist text NOT NULL, album text DEFAULT "" NOT NULL, track_number integer, disc_number integer, release_year integer, duration integer, artwork_url text, source_url text, status text DEFAULT "queued" NOT NULL, progress integer DEFAULT 0 NOT NULL, retry_count integer DEFAULT 0 NOT NULL, error text, output_path text, position integer DEFAULT 0 NOT NULL, created_at integer NOT NULL, updated_at integer NOT NULL);');
    await rawSqlite.execute('CREATE TABLE song_verified_sources (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, song_id integer NOT NULL UNIQUE, youtube_url text NOT NULL, video_id text, source_title text, source_artist text, verified integer DEFAULT 1 NOT NULL, verified_at integer NOT NULL, processed_at integer);');

    await rawSqlite.execute("INSERT INTO libraries (id, name, path) VALUES (1, 'Mig Lib', '/mig');");
    await rawSqlite.execute("INSERT INTO artists (id, name) VALUES (1, 'Mig Artist');");
    await rawSqlite.execute("INSERT INTO songs (id, library_id, artist_id, title, main_audio_path) VALUES (1, 1, 1, 'Song A', '/mig/SongA.mp3');");
    await rawSqlite.execute("INSERT INTO songs (id, library_id, artist_id, title, main_audio_path) VALUES (2, 1, 1, 'Song B', '/mig/SongB.mp3');");

    // Song A: Row 1 has LRC only, Row 2 has eLRC only
    await rawSqlite.execute({ sql: 'INSERT INTO lyrics (song_id, lrc_path, elrc_path) VALUES (1, ?, NULL);', args: [validLrcA] });
    await rawSqlite.execute({ sql: 'INSERT INTO lyrics (song_id, lrc_path, elrc_path) VALUES (1, ?, ?);', args: ['', validElrcA] });

    // Song B: Row 1 has invalid/empty LRC + valid eLRC, Row 2 has valid LRC + empty eLRC
    await rawSqlite.execute({ sql: 'INSERT INTO lyrics (song_id, lrc_path, elrc_path) VALUES (2, ?, ?);', args: [invalidLrcB, validElrcB] });
    await rawSqlite.execute({ sql: 'INSERT INTO lyrics (song_id, lrc_path, elrc_path) VALUES (2, ?, NULL);', args: [validLrcB] });
    rawSqlite.close();

    // Run real setupDatabase() migration against this legacy DB
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = migDir;
    try {
      await dbModule.setupDatabase();

      const rowsA = await dbModule.sqlite.execute('SELECT lrc_path, elrc_path FROM lyrics WHERE song_id = 1;');
      assert.strictEqual(rowsA.rows.length, 1, 'Song A duplicates must collapse into 1 row');
      assert.strictEqual((rowsA.rows[0] as any).lrc_path, validLrcA);
      assert.strictEqual((rowsA.rows[0] as any).elrc_path, validElrcA);

      const rowsB = await dbModule.sqlite.execute('SELECT lrc_path, elrc_path FROM lyrics WHERE song_id = 2;');
      assert.strictEqual(rowsB.rows.length, 1, 'Song B duplicates must collapse into 1 row');
      assert.strictEqual((rowsB.rows[0] as any).lrc_path, validLrcB, 'Valid LRC path must be preferred over corrupt/empty path');
      assert.strictEqual((rowsB.rows[0] as any).elrc_path, validElrcB);

      // Verify all physical sidecar files remained untouched on disk
      assert.strictEqual(fs.existsSync(validLrcA), true);
      assert.strictEqual(fs.existsSync(validElrcA), true);
      assert.strictEqual(fs.existsSync(invalidLrcB), true, 'Duplicate cleanup must never delete physical files');
      assert.strictEqual(fs.existsSync(validLrcB), true);
      assert.strictEqual(fs.existsSync(validElrcB), true);

      // Verify unique index applied and integrity checks pass
      const idxAfter = await dbModule.sqlite.execute('PRAGMA index_list(lyrics);');
      assert.ok(idxAfter.rows.some((r: any) => r.name === 'lyrics_song_id_unique'));
      const integ = await dbModule.sqlite.execute('PRAGMA integrity_check;');
      assert.strictEqual(Object.values(integ.rows[0])[0], 'ok');
      const fk = await dbModule.sqlite.execute('PRAGMA foreign_key_check;');
      assert.strictEqual(fk.rows.length, 0);
    } finally {
      try { dbModule.sqlite.close(); } catch {}
      process.env.DATA_DIR = prevDataDir;
      await dbModule.setupDatabase();
    }
  });
});
