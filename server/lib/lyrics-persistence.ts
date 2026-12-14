import fs from 'node:fs';
import { and, asc, eq, ne, or, sql } from 'drizzle-orm';
import * as dbModule from '../db/index.js';
import { lyrics } from '../db/schema.js';
import { isLrcContentValid } from './lyrics.js';
import { isValidStandardLrcResult, isValidWordSyncedElrcResult } from '../lyrics/manager.js';

export type LyricsFormat = 'lrc' | 'elrc';

export interface ReconcileDuplicatesResult {
  reconciledSongs: number;
  deletedDuplicateRows: number;
}

export interface ClearLyricsFormatResult {
  row: typeof lyrics.$inferSelect | null;
  hasLrc: boolean;
  hasElrc: boolean;
}

function isSqliteBusyError(err: unknown): boolean {
  const anyErr = err as any;
  const code = String(anyErr?.code || anyErr?.cause?.code || '');
  const message = String(anyErr?.message || anyErr?.cause?.message || '');
  return code === 'SQLITE_BUSY' || /SQLITE_BUSY|database is locked/i.test(message);
}

async function withSqliteBusyRetry<T>(fn: () => Promise<T>, maxAttempts = 8): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (!isSqliteBusyError(err) || attempt === maxAttempts) {
        throw err;
      }
      const delayMs = Math.min(120, 12 * attempt + Math.floor(Math.random() * 12));
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError;
}

export function isValidLyricsFileContent(content: string | null | undefined, format: LyricsFormat): boolean {
  if (!content || typeof content !== 'string') return false;
  return format === 'elrc'
    ? isValidWordSyncedElrcResult(content)
    : isValidStandardLrcResult(content);
}

export function isLyricsFileValidOnDisk(filePath: string | null | undefined, format: LyricsFormat): boolean {
  if (!filePath || typeof filePath !== 'string' || filePath.trim().length === 0) {
    return false;
  }
  if (!fs.existsSync(filePath)) {
    return false;
  }
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    return isValidLyricsFileContent(content, format);
  } catch {
    return false;
  }
}

/**
 * Scores candidate DB paths for duplicate-row merging.
 * Valid existing files strictly outrank invalid/empty/non-existent paths.
 * Non-empty DB references are still retained if no better valid disk path exists.
 */
function scoreCandidatePath(filePath: string | null | undefined, format: LyricsFormat): number {
  if (!filePath || typeof filePath !== 'string' || filePath.trim().length === 0) {
    return 0;
  }
  if (fs.existsSync(filePath)) {
    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      const hasText = content.trim().length > 0;
      if (format === 'elrc') {
        if (isValidWordSyncedElrcResult(content)) return 5;
        return hasText ? 2 : 1;
      }
      if (isValidStandardLrcResult(content)) return 5;
      if (isLrcContentValid(content)) return 4;
      return hasText ? 2 : 1;
    } catch {
      return 1;
    }
  }
  return 2;
}

function pickBestPath(paths: Array<string | null | undefined>, format: LyricsFormat): string | null {
  let bestPath: string | null = null;
  let bestScore = 0;

  for (const candidate of paths) {
    if (!candidate || typeof candidate !== 'string' || candidate.trim().length === 0) {
      continue;
    }
    const score = scoreCandidatePath(candidate, format);
    if (score > bestScore) {
      bestScore = score;
      bestPath = candidate;
    }
  }

  return bestPath;
}

/**
 * Merges any legacy duplicate rows per song_id in the `lyrics` table into a single
 * retained row (lowest id) without discarding valid LRC/eLRC DB references and without
 * ever deleting physical `.lrc` or `.elrc.lrc` files from disk.
 */
export async function reconcileDuplicateLyricsRecords(
  database = dbModule.db,
  sqliteClient = dbModule.sqlite
): Promise<ReconcileDuplicatesResult> {
  const tableCheck = await sqliteClient.execute(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='lyrics';"
  );
  if (!tableCheck.rows || tableCheck.rows.length === 0) {
    return { reconciledSongs: 0, deletedDuplicateRows: 0 };
  }

  const colInfo = await sqliteClient.execute('PRAGMA table_info(lyrics);');
  const hasElrcCol = Boolean(colInfo.rows?.some((r: any) => r.name === 'elrc_path'));

  let reconciledSongs = 0;
  let deletedDuplicateRows = 0;

  if (!hasElrcCol) {
    const dupSongsRes = await sqliteClient.execute(
      'SELECT song_id FROM lyrics GROUP BY song_id HAVING COUNT(*) > 1;'
    );
    for (const groupRow of dupSongsRes.rows || []) {
      const songId = Number((groupRow as any).song_id);
      if (!Number.isFinite(songId)) continue;

      await withSqliteBusyRetry(async () => {
        await sqliteClient.execute('BEGIN IMMEDIATE;');
        try {
          const rowsRes = await sqliteClient.execute({
            sql: 'SELECT id, song_id, lrc_path FROM lyrics WHERE song_id = ? ORDER BY id ASC;',
            args: [songId],
          });
          const rows = rowsRes.rows || [];
          if (rows.length <= 1) {
            await sqliteClient.execute('COMMIT;');
            return;
          }

          const retainedId = Number((rows[0] as any).id);
          const bestLrcPath = pickBestPath(
            rows.map((r: any) => (r.lrc_path != null ? String(r.lrc_path) : null)),
            'lrc'
          ) ?? '';

          await sqliteClient.execute({
            sql: 'UPDATE lyrics SET lrc_path = ? WHERE id = ?;',
            args: [bestLrcPath, retainedId],
          });

          const verifyRes = await sqliteClient.execute({
            sql: 'SELECT lrc_path FROM lyrics WHERE id = ? LIMIT 1;',
            args: [retainedId],
          });
          const verifiedLrc = verifyRes.rows?.[0] ? String((verifyRes.rows[0] as any).lrc_path ?? '') : null;
          if (verifiedLrc !== bestLrcPath) {
            throw new Error(`Failed to verify merged lyrics row id=${retainedId} for songId=${songId}`);
          }

          const delRes = await sqliteClient.execute({
            sql: 'DELETE FROM lyrics WHERE song_id = ? AND id != ?;',
            args: [songId, retainedId],
          });
          await sqliteClient.execute('COMMIT;');

          reconciledSongs++;
          deletedDuplicateRows += Number(delRes.rowsAffected ?? rows.length - 1);
          console.log(
            `[LyricsDB] Reconciled ${rows.length} legacy duplicate lyrics rows for songId=${songId} into row id=${retainedId}`
          );
        } catch (err) {
          await sqliteClient.execute('ROLLBACK;').catch(() => {});
          console.error(`[LyricsDB] Duplicate lyrics reconciliation failed for songId=${songId}:`, err);
          throw err;
        }
      });
    }

    return { reconciledSongs, deletedDuplicateRows };
  }

  const dupGroups = await database
    .select({ songId: lyrics.songId })
    .from(lyrics)
    .groupBy(lyrics.songId)
    .having(sql`count(*) > 1`);

  for (const { songId } of dupGroups) {
    await withSqliteBusyRetry(async () => {
      await database.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(lyrics)
          .where(eq(lyrics.songId, songId))
          .orderBy(asc(lyrics.id));

        if (rows.length <= 1) return;

        const retained = rows[0];
        const bestLrcPath = pickBestPath(rows.map((r) => r.lrcPath), 'lrc') ?? '';
        const bestElrcPath = pickBestPath(rows.map((r) => r.elrcPath), 'elrc') ?? null;

        await tx
          .update(lyrics)
          .set({
            lrcPath: bestLrcPath,
            elrcPath: bestElrcPath,
          })
          .where(eq(lyrics.id, retained.id));

        const [verified] = await tx
          .select()
          .from(lyrics)
          .where(eq(lyrics.id, retained.id))
          .limit(1);

        if (
          !verified ||
          (verified.lrcPath ?? '') !== bestLrcPath ||
          (verified.elrcPath ?? null) !== bestElrcPath
        ) {
          throw new Error(`Failed to verify merged lyrics record for songId=${songId} before duplicate cleanup`);
        }

        const deleted = await tx
          .delete(lyrics)
          .where(and(eq(lyrics.songId, songId), ne(lyrics.id, retained.id)))
          .returning({ id: lyrics.id });

        reconciledSongs++;
        deletedDuplicateRows += deleted.length;
        console.log(
          `[LyricsDB] Reconciled ${rows.length} duplicate lyrics rows for songId=${songId} into row id=${retained.id} (lrc=${Boolean(bestLrcPath)}, elrc=${Boolean(bestElrcPath)})`
        );
      });
    });
  }

  return { reconciledSongs, deletedDuplicateRows };
}

/**
 * Atomically upserts a single lyrics format path (`lrc` or `elrc`) for a song
 * using SQLite `ON CONFLICT(song_id) DO UPDATE`, guaranteeing exactly one row
 * per song and never overwriting the opposite format's column.
 */
export async function upsertSongLyricsFormat(
  songId: number,
  format: LyricsFormat,
  filePath: string,
  database = dbModule.db
): Promise<typeof lyrics.$inferSelect> {
  if (!filePath || filePath.trim().length === 0) {
    throw new Error(`Cannot upsert empty ${format} filePath for songId=${songId}`);
  }

  return withSqliteBusyRetry(async () => {
    if (format === 'lrc') {
      const [row] = await database
        .insert(lyrics)
        .values({
          songId,
          lrcPath: filePath,
          elrcPath: null,
        })
        .onConflictDoUpdate({
          target: lyrics.songId,
          set: { lrcPath: filePath },
        })
        .returning();
      return row;
    }

    const [row] = await database
      .insert(lyrics)
      .values({
        songId,
        lrcPath: '',
        elrcPath: filePath,
      })
      .onConflictDoUpdate({
        target: lyrics.songId,
        set: { elrcPath: filePath },
      })
      .returning();
    return row;
  });
}

/**
 * Atomically upserts one or both non-empty lyrics paths (`lrcPath`, `elrcPath`)
 * without overwriting omitted/empty columns on an existing row.
 */
export async function upsertSongLyricsPaths(
  songId: number,
  paths: { lrcPath?: string | null; elrcPath?: string | null },
  database = dbModule.db
): Promise<typeof lyrics.$inferSelect | null> {
  const lrcVal = paths.lrcPath && paths.lrcPath.trim().length > 0 ? paths.lrcPath : null;
  const elrcVal = paths.elrcPath && paths.elrcPath.trim().length > 0 ? paths.elrcPath : null;

  if (!lrcVal && !elrcVal) {
    const [existing] = await database.select().from(lyrics).where(eq(lyrics.songId, songId)).limit(1);
    return existing || null;
  }

  if (lrcVal && !elrcVal) {
    return upsertSongLyricsFormat(songId, 'lrc', lrcVal, database);
  }
  if (!lrcVal && elrcVal) {
    return upsertSongLyricsFormat(songId, 'elrc', elrcVal, database);
  }

  return withSqliteBusyRetry(async () => {
    const [row] = await database
      .insert(lyrics)
      .values({
        songId,
        lrcPath: lrcVal!,
        elrcPath: elrcVal!,
      })
      .onConflictDoUpdate({
        target: lyrics.songId,
        set: {
          lrcPath: lrcVal!,
          elrcPath: elrcVal!,
        },
      })
      .returning();
    return row;
  });
}

/**
 * Non-destructively merges candidate lyrics paths into `songId` (used during
 * duplicate song consolidation so existing valid paths are never overwritten).
 */
export async function mergeSongLyricsPathsNonDestructive(
  songId: number,
  paths: { lrcPath?: string | null; elrcPath?: string | null },
  database = dbModule.db
): Promise<typeof lyrics.$inferSelect | null> {
  return withSqliteBusyRetry(async () => {
    return database.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(lyrics)
        .where(eq(lyrics.songId, songId))
        .limit(1);

      const nextLrc = pickBestPath([existing?.lrcPath, paths.lrcPath], 'lrc') ?? '';
      const nextElrc = pickBestPath([existing?.elrcPath, paths.elrcPath], 'elrc') ?? null;

      if (!nextLrc && !nextElrc) {
        return existing || null;
      }

      if (!existing) {
        const [inserted] = await tx
          .insert(lyrics)
          .values({
            songId,
            lrcPath: nextLrc,
            elrcPath: nextElrc,
          })
          .onConflictDoUpdate({
            target: lyrics.songId,
            set: {
              ...(nextLrc ? { lrcPath: nextLrc } : {}),
              ...(nextElrc ? { elrcPath: nextElrc } : {}),
            },
          })
          .returning();
        return inserted;
      }

      const [updated] = await tx
        .update(lyrics)
        .set({
          lrcPath: nextLrc,
          elrcPath: nextElrc,
        })
        .where(eq(lyrics.id, existing.id))
        .returning();
      return updated;
    });
  });
}

/**
 * Atomically clears one format (`lrc` or `elrc`) for a song inside a transaction.
 * Preserves the other format's path when present, and removes the DB row only if
 * neither format remains set.
 */
export async function clearSongLyricsFormat(
  songId: number,
  format: LyricsFormat,
  database = dbModule.db
): Promise<ClearLyricsFormatResult> {
  return withSqliteBusyRetry(async () => {
    return database.transaction(async (tx) => {
      const [rec] = await tx
        .select()
        .from(lyrics)
        .where(eq(lyrics.songId, songId))
        .limit(1);

      if (!rec) {
        return { row: null, hasLrc: false, hasElrc: false };
      }

      const nextLrc = format === 'lrc' ? '' : (rec.lrcPath ?? '');
      const nextElrc = format === 'elrc' ? null : (rec.elrcPath ?? null);
      const hasLrc = nextLrc.trim().length > 0;
      const hasElrc = Boolean(nextElrc && nextElrc.trim().length > 0);

      if (!hasLrc && !hasElrc) {
        await tx.delete(lyrics).where(eq(lyrics.id, rec.id));
        return { row: null, hasLrc: false, hasElrc: false };
      }

      const updates = format === 'lrc' ? { lrcPath: '' } : { elrcPath: null };
      const [updated] = await tx
        .update(lyrics)
        .set(updates)
        .where(eq(lyrics.id, rec.id))
        .returning();

      return { row: updated, hasLrc, hasElrc };
    });
  });
}

/**
 * Clears references to a removed `.lrc` or `.elrc.lrc` file path from `lyrics`,
 * preserving any companion format on the same row and deleting the row only if empty.
 */
export async function clearMatchingLyricsFilePath(
  filePath: string,
  database = dbModule.db
): Promise<void> {
  await withSqliteBusyRetry(async () => {
    await database.transaction(async (tx) => {
      const matchedRows = await tx
        .select()
        .from(lyrics)
        .where(or(eq(lyrics.lrcPath, filePath), eq(lyrics.elrcPath, filePath)));

      for (const rec of matchedRows) {
        const nextLrc = rec.lrcPath === filePath ? '' : (rec.lrcPath ?? '');
        const nextElrc = rec.elrcPath === filePath ? null : (rec.elrcPath ?? null);
        const hasLrc = nextLrc.trim().length > 0;
        const hasElrc = Boolean(nextElrc && nextElrc.trim().length > 0);

        if (!hasLrc && !hasElrc) {
          await tx.delete(lyrics).where(eq(lyrics.id, rec.id));
        } else {
          await tx
            .update(lyrics)
            .set({ lrcPath: nextLrc, elrcPath: nextElrc })
            .where(eq(lyrics.id, rec.id));
        }
      }
    });
  });
}

/**
 * Reconciles missing physical lyrics files for a song during library scans:
 * preserves existing format paths, clears missing ones, and deletes row only if neither exists.
 */
export async function reconcileSongMissingLyricsPaths(
  songId: number,
  database = dbModule.db
): Promise<void> {
  await withSqliteBusyRetry(async () => {
    await database.transaction(async (tx) => {
      const [lyr] = await tx
        .select()
        .from(lyrics)
        .where(eq(lyrics.songId, songId))
        .limit(1);

      if (!lyr) return;

      const lrcExists = Boolean(lyr.lrcPath && lyr.lrcPath.trim().length > 0 && fs.existsSync(lyr.lrcPath));
      const elrcExists = Boolean(lyr.elrcPath && lyr.elrcPath.trim().length > 0 && fs.existsSync(lyr.elrcPath));

      if (!lrcExists && !elrcExists) {
        await tx.delete(lyrics).where(eq(lyrics.id, lyr.id));
      } else if (!lrcExists && lyr.lrcPath) {
        await tx.update(lyrics).set({ lrcPath: '' }).where(eq(lyrics.id, lyr.id));
      } else if (!elrcExists && lyr.elrcPath) {
        await tx.update(lyrics).set({ elrcPath: null }).where(eq(lyrics.id, lyr.id));
      }
    });
  });
}
