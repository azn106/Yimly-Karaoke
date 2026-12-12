import { db } from '../db/index.js';
import { artists, songs, songArtists, albums, lyrics } from '../db/schema.js';
import { eq, sql, and, like, isNull, isNotNull, inArray } from 'drizzle-orm';

/**
 * Splits common flattened multi-artist credits while preserving artist spelling.
 * Prefer structured source arrays when available; this is a fallback for raw tags.
 * Parenthetical name details such as "SOLTO (FR)" remain intact.
 */
export function parseArtists(rawArtist?: string | null, rawArtists?: (string | null | undefined)[] | null): string[] {
  const result: string[] = [];
  const seenLower = new Set<string>();

  const processChunk = (chunk: string) => {
    if (!chunk) return;
    // Sources commonly flatten artist credits with commas, semicolons, or spaced ampersands.
    // Do not split on arbitrary punctuation or unspaced ampersands inside artist names.
    const parts = chunk.split(/\s*;\s*|\s*,\s*|\s+&\s+|\s+\+\s+|\s+(?:feat(?:uring)?\.?|ft\.?)\s+/i);
    for (const rawPart of parts) {
      const part = rawPart.trim();
      if (!part) continue;
      const lower = part.toLocaleLowerCase();
      if (!seenLower.has(lower)) {
        seenLower.add(lower);
        result.push(part);
      }
    }
  };

  if (Array.isArray(rawArtists)) {
    for (const artist of rawArtists) {
      if (typeof artist === 'string') processChunk(artist);
    }
  }
  if (typeof rawArtist === 'string') processChunk(rawArtist);

  return result.length ? result : ['Unknown Artist'];
}

/**
 * Formats a list of artist objects or names for display (e.g. "Andrea Bocelli · Matteo Bocelli")
 */
export function formatArtistDisplay(artistList: Array<{ name: string } | string> | string | undefined | null): string {
  if (!artistList) return 'Unknown Artist';
  if (typeof artistList === 'string') {
    const parsed = parseArtists(artistList);
    return parsed.join(' · ');
  }
  if (Array.isArray(artistList)) {
    const names = artistList
      .map(a => (typeof a === 'string' ? a : a.name))
      .map(n => n.trim())
      .filter(Boolean);
    if (names.length === 0) return 'Unknown Artist';
    return names.join(' · ');
  }
  return 'Unknown Artist';
}

/**
 * Finds an existing artist by case-insensitive name, or creates a new artist record.
 * Avoids duplicate artist records caused by case or leading/trailing whitespace differences.
 */
export async function getOrCreateArtist(artistName: string, initialArtistArtwork?: string | null): Promise<number> {
  const trimmed = artistName.trim();
  if (!trimmed) {
    return getOrCreateArtist('Unknown Artist', initialArtistArtwork);
  }

  // Case-insensitive lookup
  const existing = await db.select()
    .from(artists)
    .where(sql`LOWER(TRIM(${artists.name})) = LOWER(TRIM(${trimmed}))`)
    .limit(1);

  if (existing.length > 0) {
    return existing[0].id;
  }

  // Insert new artist (dedicated artist portrait remains null until verified from provider)
  const inserted = await db.insert(artists).values({
    name: trimmed,
  }).returning();

  return inserted[0].id;
}

/**
 * Links a song to multiple artists in song_artists table, maintaining position.
 * Also cleans up previous links for this song.
 */
export async function syncSongArtists(songId: number, artistIds: number[]): Promise<void> {
  if (artistIds.length === 0) return;

  // Clear existing song_artists entries for this song
  await db.delete(songArtists).where(eq(songArtists.songId, songId));

  // Insert new entries
  for (let i = 0; i < artistIds.length; i++) {
    await db.insert(songArtists).values({
      songId,
      artistId: artistIds[i],
      position: i,
    });
  }
}

/**
 * Backfills / normalizes any existing database records containing semicolon-separated artists.
 * 1. Finds any artist records whose name contains ';'
 * 2. Splits them into individual artist records (getOrCreateArtist)
 * 3. Re-links all songs to the individual artists in song_artists and updates songs.artistId to primary artist
 * 4. Deletes obsolete semicolon artist records
 * 5. Ensures all songs have at least one record in song_artists
 */
export async function normalizeMultiArtistsInDatabase(): Promise<void> {
  try {
    // 1. Find all artists with semicolons in name
    const semicolonArtists = await db.select()
      .from(artists)
      .where(like(artists.name, '%;%'));

    for (const legacyArtist of semicolonArtists) {
      const parsedNames = parseArtists(legacyArtist.name);
      if (parsedNames.length === 0) continue;

      const newArtistIds: number[] = [];
      for (const name of parsedNames) {
        const id = await getOrCreateArtist(name, legacyArtist.artworkPath);
        newArtistIds.push(id);
      }

      const primaryArtistId = newArtistIds[0];

      // Find all songs linked to this legacy artist
      const linkedSongs = await db.select().from(songs).where(eq(songs.artistId, legacyArtist.id));
      for (const song of linkedSongs) {
        // Update song primary artist
        await db.update(songs)
          .set({ artistId: primaryArtistId })
          .where(eq(songs.id, song.id));

        // Sync many-to-many relationship
        await syncSongArtists(song.id, newArtistIds);
      }

      // Find any albums linked to this legacy artist
      const linkedAlbums = await db.select().from(albums).where(eq(albums.artistId, legacyArtist.id));
      for (const album of linkedAlbums) {
        await db.update(albums)
          .set({ artistId: primaryArtistId })
          .where(eq(albums.id, album.id));
      }

      // Delete the obsolete semicolon artist record
      await db.delete(artists).where(eq(artists.id, legacyArtist.id));
    }

    // 2. Ensure every song in the database has corresponding song_artists records
    const allDbSongs = await db.select({ id: songs.id, artistId: songs.artistId }).from(songs);
    for (const s of allDbSongs) {
      const existingLinks = await db.select()
        .from(songArtists)
        .where(eq(songArtists.songId, s.id))
        .limit(1);

      if (existingLinks.length === 0 && s.artistId) {
        await db.insert(songArtists).values({
          songId: s.id,
          artistId: s.artistId,
          position: 0,
        });
      }
    }
  } catch (error) {
    console.error('Error normalizing multi-artists in database:', error);
  }
}

/**
 * Cleans up orphaned albums, artists, and song_artists relationships from the database.
 *
 * Rules:
 * 1. Remove song_artists rows referencing non-existent songs or non-existent artists.
 * 2. Remove lyrics rows referencing non-existent songs.
 * 3. Remove album records that have 0 associated songs.
 * 4. Remove artist records that have 0 associated songs (neither as primary artist in songs nor in song_artists)
 *    and no remaining albums.
 */
export async function cleanupOrphanedRecords(): Promise<{
  deletedSongArtists: number;
  deletedAlbums: number;
  deletedArtists: number;
}> {
  try {
    return await db.transaction(async (tx) => {
      const deletedSaRows = await tx.delete(songArtists)
        .where(sql`NOT EXISTS (SELECT 1 FROM songs WHERE songs.id = ${songArtists.songId}) OR NOT EXISTS (SELECT 1 FROM artists WHERE artists.id = ${songArtists.artistId})`)
        .returning({ id: songArtists.id });

      await tx.delete(lyrics)
        .where(sql`NOT EXISTS (SELECT 1 FROM songs WHERE songs.id = ${lyrics.songId})`);

      const deletedAlbumRows = await tx.delete(albums)
        .where(sql`NOT EXISTS (SELECT 1 FROM songs WHERE songs.album_id = ${albums.id})`)
        .returning({ id: albums.id });

      const deletedArtistRows = await tx.delete(artists)
        .where(sql`NOT EXISTS (SELECT 1 FROM songs WHERE songs.artist_id = ${artists.id}) AND NOT EXISTS (SELECT 1 FROM song_artists WHERE song_artists.artist_id = ${artists.id}) AND NOT EXISTS (SELECT 1 FROM albums WHERE albums.artist_id = ${artists.id})`)
        .returning({ id: artists.id });

      return {
        deletedSongArtists: deletedSaRows.length,
        deletedAlbums: deletedAlbumRows.length,
        deletedArtists: deletedArtistRows.length,
      };
    });
  } catch (error) {
    console.error('Error during cleanupOrphanedRecords:', error);
    throw error;
  }
}

