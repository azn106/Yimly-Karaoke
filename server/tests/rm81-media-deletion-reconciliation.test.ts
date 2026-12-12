import test from 'node:test';
import assert from 'node:assert';
import express from 'express';
import http from 'http';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import fs from 'fs';
import path from 'path';
import { eq, and } from 'drizzle-orm';

const testDataDir = path.resolve(process.cwd(), 'data/test_rm81_media_deletion_reconciliation');
if (fs.existsSync(testDataDir)) {
  fs.rmSync(testDataDir, { recursive: true, force: true });
}
fs.mkdirSync(testDataDir, { recursive: true });
process.env.DATA_DIR = testDataDir;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'yimly_deterministic_test_jwt_secret_ci_only_32_bytes_safe';

const dbModule = await import('../db/index.js');
await dbModule.setupDatabase();

const { db } = dbModule;
const { users, libraries, artists, songs, playlists, playlistSongs, lyrics, favorites, songArtists } = await import('../db/schema.js');
const { scanLibrary, removeSingleFile, importSingleAudioFile } = await import('../lib/scanner.js');

test('RM8.1 Media Deletion Reconciliation & Safeguards Suite', async (t) => {
  const hashedPassword = await bcrypt.hash('password123', 10);
  const now = new Date();
  const [adminUser] = await db.insert(users).values({
    username: 'rm81_admin',
    password: hashedPassword,
    role: 'administrator',
    createdAt: now,
    updatedAt: now,
  }).returning();

  const token = jwt.sign({ id: adminUser.id, username: adminUser.username, role: adminUser.role }, process.env.JWT_SECRET!);

  // Setup express app for explicit DELETE song verification
  const app = express();
  app.use(express.json());
  const songsRoutes = (await import('../routes/songs.js')).default;
  app.use('/api/songs', songsRoutes);

  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, resolve));
  const address = server.address() as any;
  const baseUrl = `http://localhost:${address.port}`;

  t.after(() => {
    server.close();
    if (fs.existsSync(testDataDir)) {
      fs.rmSync(testDataDir, { recursive: true, force: true });
    }
  });

  const libDir = path.join(testDataDir, 'library_media');
  fs.mkdirSync(libDir, { recursive: true });

  const [lib] = await db.insert(libraries).values({
    name: 'RM81 Library',
    path: libDir,
    lastScan: now,
  }).returning();

  const [artist] = await db.insert(artists).values({
    name: 'RM81 Artist',
  }).returning();

  await t.test('1. Main audio deleted while instrumental remains clears mainAudioPath and sets variant to instrumental', async () => {
    const mainPath = path.join(libDir, 'RM81 Artist - Song Alpha.mp3');
    const instPath = path.join(libDir, 'RM81 Artist - Song Alpha (Instrumental).mp3');
    fs.writeFileSync(mainPath, 'dummy-main-audio-content');
    fs.writeFileSync(instPath, 'dummy-inst-audio-content');

    await importSingleAudioFile(lib.id, mainPath);
    await importSingleAudioFile(lib.id, instPath);

    const songRows = await db.select().from(songs).where(and(eq(songs.libraryId, lib.id), eq(songs.title, 'Song Alpha')));
    assert.strictEqual(songRows.length, 1);
    const songId = songRows[0].id;
    assert.strictEqual(songRows[0].mainAudioPath, mainPath);
    assert.strictEqual(songRows[0].instrumentalAudioPath, instPath);

    // Attach playlist and favorite and lyrics
    const [playlist] = await db.insert(playlists).values({
      userId: adminUser.id,
      name: 'RM81 Playlist',
      createdAt: now,
      updatedAt: now,
    }).returning();

    await db.insert(playlistSongs).values({
      playlistId: playlist.id,
      songId,
      position: 1,
      addedAt: now,
    });

    await db.insert(favorites).values({
      userId: adminUser.id,
      songId,
      createdAt: now,
    });

    await db.insert(lyrics).values({
      songId,
      lrcPath: path.join(libDir, 'RM81 Artist - Song Alpha.lrc'),
    });

    // Delete main audio file on disk and call removeSingleFile
    fs.unlinkSync(mainPath);
    await removeSingleFile(lib.id, mainPath);

    const updatedSong = (await db.select().from(songs).where(eq(songs.id, songId)))[0];
    assert.ok(updatedSong, 'Song record must be preserved');
    assert.strictEqual(updatedSong.mainAudioPath, null, 'mainAudioPath must be null when main audio is deleted');
    assert.strictEqual(updatedSong.instrumentalAudioPath, instPath, 'instrumentalAudioPath must remain intact');
    assert.strictEqual(updatedSong.variant, 'instrumental', 'variant must become instrumental');

    // Verify dependencies survived
    const playlistEntries = await db.select().from(playlistSongs).where(eq(playlistSongs.playlistId, playlist.id));
    assert.strictEqual(playlistEntries.length, 1, 'Playlist association must survive main audio deletion');

    const favRows = await db.select().from(favorites).where(eq(favorites.songId, songId));
    assert.strictEqual(favRows.length, 1, 'Favorite must survive main audio deletion');

    const lyricRows = await db.select().from(lyrics).where(eq(lyrics.songId, songId));
    assert.strictEqual(lyricRows.length, 1, 'Lyrics record must survive main audio deletion');
  });

  await t.test('2. Instrumental deleted while main audio remains clears instrumentalAudioPath', async () => {
    const mainPath = path.join(libDir, 'RM81 Artist - Song Beta.mp3');
    const instPath = path.join(libDir, 'RM81 Artist - Song Beta (Instrumental).mp3');
    fs.writeFileSync(mainPath, 'dummy-main-beta');
    fs.writeFileSync(instPath, 'dummy-inst-beta');

    await importSingleAudioFile(lib.id, mainPath);
    await importSingleAudioFile(lib.id, instPath);

    const songRows = await db.select().from(songs).where(and(eq(songs.libraryId, lib.id), eq(songs.title, 'Song Beta')));
    assert.strictEqual(songRows.length, 1);
    const songId = songRows[0].id;
    assert.strictEqual(songRows[0].mainAudioPath, mainPath);
    assert.strictEqual(songRows[0].instrumentalAudioPath, instPath);

    // Unlink instrumental file and call removeSingleFile
    fs.unlinkSync(instPath);
    await removeSingleFile(lib.id, instPath);

    const updatedSong = (await db.select().from(songs).where(eq(songs.id, songId)))[0];
    assert.ok(updatedSong, 'Song record must be preserved');
    assert.strictEqual(updatedSong.mainAudioPath, mainPath, 'mainAudioPath must remain intact');
    assert.strictEqual(updatedSong.instrumentalAudioPath, null, 'instrumentalAudioPath must be null when instrumental is deleted');
  });

  await t.test('3. Both audio variants deleted clears both paths while preserving song record and dependencies', async () => {
    const mainPath = path.join(libDir, 'RM81 Artist - Song Gamma.mp3');
    fs.writeFileSync(mainPath, 'dummy-main-gamma');

    await importSingleAudioFile(lib.id, mainPath);

    const songRows = await db.select().from(songs).where(and(eq(songs.libraryId, lib.id), eq(songs.title, 'Song Gamma')));
    assert.strictEqual(songRows.length, 1);
    const songId = songRows[0].id;

    // Attach playlist
    const [playlist] = await db.insert(playlists).values({
      userId: adminUser.id,
      name: 'RM81 Gamma Playlist',
      createdAt: now,
      updatedAt: now,
    }).returning();

    await db.insert(playlistSongs).values({
      playlistId: playlist.id,
      songId,
      position: 1,
      addedAt: now,
    });

    // Unlink file and call removeSingleFile
    fs.unlinkSync(mainPath);
    await removeSingleFile(lib.id, mainPath);

    const updatedSong = (await db.select().from(songs).where(eq(songs.id, songId)))[0];
    assert.ok(updatedSong, 'Song record must be preserved when both audio variants are deleted');
    assert.strictEqual(updatedSong.mainAudioPath, null, 'mainAudioPath must be null');
    assert.strictEqual(updatedSong.instrumentalAudioPath, null, 'instrumentalAudioPath must be null');

    const playlistEntries = await db.select().from(playlistSongs).where(eq(playlistSongs.playlistId, playlist.id));
    assert.strictEqual(playlistEntries.length, 1, 'Playlist association must survive when both audio variants are deleted');

    // Run full library scan: verify scanLibrary does not remove preserved songs
    await scanLibrary(lib.id, libDir);
    const scannedSongCheck = (await db.select().from(songs).where(eq(songs.id, songId)))[0];
    assert.ok(scannedSongCheck, 'Full library scan must preserve unavailable song records without deleting them');
    assert.strictEqual(scannedSongCheck.mainAudioPath, null);
  });

  await t.test('4. Explicit DELETE of a song performs intentional permanent deletion', async () => {
    const mainPath = path.join(libDir, 'RM81 Artist - Song Delta.mp3');
    fs.writeFileSync(mainPath, 'dummy-main-delta');

    await importSingleAudioFile(lib.id, mainPath);
    const songRows = await db.select().from(songs).where(and(eq(songs.libraryId, lib.id), eq(songs.title, 'Song Delta')));
    assert.strictEqual(songRows.length, 1);
    const songId = songRows[0].id;

    // Add playlist association and favorite
    const [playlist] = await db.insert(playlists).values({
      userId: adminUser.id,
      name: 'RM81 Delta Playlist',
      createdAt: now,
      updatedAt: now,
    }).returning();
    await db.insert(playlistSongs).values({
      playlistId: playlist.id,
      songId,
      position: 1,
      addedAt: now,
    });

    // Call DELETE /api/songs/:id
    const delRes = await fetch(`${baseUrl}/api/songs/${songId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.strictEqual(delRes.status, 200, 'Explicit delete route must return 200');

    const deletedSongCheck = await db.select().from(songs).where(eq(songs.id, songId));
    assert.strictEqual(deletedSongCheck.length, 0, 'Song record must be permanently deleted by explicit DELETE');

    const cascadePlaylistEntries = await db.select().from(playlistSongs).where(eq(playlistSongs.playlistId, playlist.id));
    assert.strictEqual(cascadePlaylistEntries.length, 0, 'Playlist associations must cascade delete with explicit song deletion');
  });
});
