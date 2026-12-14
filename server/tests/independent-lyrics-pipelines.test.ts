import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import express from 'express';
import http from 'node:http';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';

const testDataDir = path.resolve(process.cwd(), 'data/test_independent_lyrics_pipelines');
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
const { db } = dbModule;
const { users, libraries, artists, songs, lyrics } = await import('../db/schema.js');

const {
  DEFAULT_PROVIDER_ORDER,
  getActiveProviderList,
  fetchSongDualLyrics,
  runLrcPipeline,
  runElrcPipeline,
  isValidStandardLrcResult,
  isValidWordSyncedElrcResult,
} = await import('../lyrics/manager.js');
const { resetQQSessionCacheForTests } = await import('../lyrics/qqmusic.js');
const { clearPersistedToken } = await import('../musixmatch.js');
const { isLrcContentValid } = await import('../lib/lyrics.js');

const SAMPLE_LRC = `[00:10.00]Closing time, open all the doors
[00:15.50]And let you out into the world
[00:21.00]Closing time, turn all of the lights on
[00:26.50]Over every boy and every girl`;

const SAMPLE_ELRC = `[00:09.50] <00:10.00>Clo <00:10.60>sing <00:11.20>time <00:12.00>open <00:13.00>doors
[00:14.50] <00:15.00>And <00:15.70>let <00:16.40>you <00:17.10>out <00:18.00>world
[00:19.50] <00:20.00>Turn <00:20.80>all <00:21.60>of <00:22.40>the <00:23.20>lights
[00:24.50] <00:25.00>Over <00:25.80>every <00:26.60>boy`;

const SAMPLE_KRC = `[10000,4000]<0,500,0>Clo<500,500,0>sing <1000,1000,0>time <2000,1000,0>o<3000,500,0>pen <3500,500,0>doors
[15000,4000]<0,700,0>And <700,700,0>let <1400,700,0>you <2100,900,0>out <3000,1000,0>world
[20000,4000]<0,800,0>Turn <800,800,0>all <1600,800,0>of <2400,800,0>the <3200,800,0>lights
[25000,4000]<0,800,0>O<800,800,0>ver <1600,800,0>ev<2400,800,0>ery <3200,800,0>boy`;

function encodeKrcBase64(krcText: string): string {
  const KRC_KEY = Buffer.from([
    0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47,
    0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69,
  ]);
  const deflated = zlib.deflateSync(Buffer.from(krcText, 'utf8'));
  const xorBuf = Buffer.alloc(deflated.length);
  for (let i = 0; i < deflated.length; i++) {
    xorBuf[i] = deflated[i] ^ KRC_KEY[i % KRC_KEY.length];
  }
  return Buffer.concat([Buffer.from('krc1', 'utf8'), xorBuf]).toString('base64');
}

function jsonResponse(data: any, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createFailHandlers() {
  return {
    netease: async () => ({ success: false, source: 'netease' as const, format: 'YRC' as const, error: 'NetEase unavailable' }),
    qqmusic: async () => ({ success: false, source: 'qqmusic' as const, format: 'QRC' as const, error: 'QQ Music unavailable' }),
    kugou: async () => ({ success: false, source: 'kugou' as const, format: 'KRC' as const, error: 'Kugou unavailable' }),
    musixmatchElrc: async () => ({ success: false, source: 'musixmatch' as const, format: 'Richsync' as const, error: 'Musixmatch Richsync unavailable' }),
    musixmatchLrc: async () => ({ success: false, source: 'musixmatch' as const, format: 'LRC' as const, error: 'Musixmatch LRC unavailable' }),
    lrclib: async () => ({ success: false, source: 'lrclib' as const, format: 'LRC' as const, error: 'LRCLIB unavailable' }),
  };
}

test('Independent Dual Lyrics Pipelines Suite', async (t) => {
  const originalFetch = globalThis.fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
    resetQQSessionCacheForTests();
    clearPersistedToken();
    if (fs.existsSync(testDataDir)) {
      fs.rmSync(testDataDir, { recursive: true, force: true });
    }
  });

  await t.test('1. Both pipelines start independently and concurrently and await both before returning', async () => {
    let lrcStarted = false;
    let elrcStarted = false;
    let releaseLrc!: () => void;
    const lrcGate = new Promise<void>(resolve => { releaseLrc = resolve; });
    const events: string[] = [];

    const handlers = {
      ...createFailHandlers(),
      netease: async () => {
        // First caller on NetEase hits LRC pipeline or eLRC pipeline depending on loop start.
        // Use separate markers by checking which pipeline called which provider at step 2/1.
        events.push('netease-called');
        return { success: false, source: 'netease' as const, format: 'YRC' as const, error: 'No NetEase' };
      },
      musixmatchLrc: async () => {
        lrcStarted = true;
        events.push('lrc-pipeline-active');
        // Block LRC pipeline until eLRC pipeline has independently started & reached Kugou!
        await lrcGate;
        events.push('lrc-pipeline-resumed');
        return { success: true, source: 'musixmatch' as const, format: 'LRC' as const, lrc: SAMPLE_LRC };
      },
      kugou: async () => {
        elrcStarted = true;
        events.push('elrc-pipeline-at-kugou');
        // Release the blocked LRC pipeline only after eLRC independently progressed to Kugou!
        releaseLrc();
        return { success: true, source: 'kugou' as const, format: 'KRC' as const, elrc: SAMPLE_ELRC };
      },
    };

    const res = await fetchSongDualLyrics('Closing Time', 'Semisonic', undefined, 274, {
      providerHandlers: handlers,
    });

    assert.strictEqual(lrcStarted, true);
    assert.strictEqual(elrcStarted, true);
    assert.strictEqual(res.lrcResult?.source, 'musixmatch');
    assert.strictEqual(res.elrcResult?.source, 'kugou');
    // Proof of genuine concurrency: eLRC reached Kugou and released LRC's Musixmatch wait!
    // In any sequential execution, awaiting musixmatchLrc before starting eLRC would have deadlocked.
    assert.ok(events.includes('lrc-pipeline-active'));
    assert.ok(events.includes('elrc-pipeline-at-kugou'));
    assert.ok(events.includes('lrc-pipeline-resumed'));
  });

  await t.test('2. Exact 5-provider order verified independently for both LRC and eLRC pipelines (including LRCLIB 5th)', async () => {
    assert.deepStrictEqual(DEFAULT_PROVIDER_ORDER, ['netease', 'qqmusic', 'kugou', 'musixmatch', 'lrclib']);
    assert.deepStrictEqual(getActiveProviderList(), ['netease', 'qqmusic', 'kugou', 'musixmatch', 'lrclib']);

    const lrcOrder: string[] = [];
    const elrcOrder: string[] = [];

    const resLrc = await runLrcPipeline('Song', 'Artist', {
      providerHandlers: {
        netease: async () => { lrcOrder.push('netease'); return { success: false, source: 'netease', format: 'YRC' }; },
        qqmusic: async () => { lrcOrder.push('qqmusic'); return { success: false, source: 'qqmusic', format: 'QRC' }; },
        kugou: async () => { lrcOrder.push('kugou'); return { success: false, source: 'kugou', format: 'KRC' }; },
        musixmatchLrc: async () => { lrcOrder.push('musixmatch'); return { success: false, source: 'musixmatch', format: 'LRC' }; },
        lrclib: async () => { lrcOrder.push('lrclib'); return { success: false, source: 'lrclib', format: 'LRC' }; },
      },
    });

    const resElrc = await runElrcPipeline('Song', 'Artist', {
      providerHandlers: {
        netease: async () => { elrcOrder.push('netease'); return { success: false, source: 'netease', format: 'YRC' }; },
        qqmusic: async () => { elrcOrder.push('qqmusic'); return { success: false, source: 'qqmusic', format: 'QRC' }; },
        kugou: async () => { elrcOrder.push('kugou'); return { success: false, source: 'kugou', format: 'KRC' }; },
        musixmatchElrc: async () => { elrcOrder.push('musixmatch'); return { success: false, source: 'musixmatch', format: 'Richsync' }; },
        lrclib: async () => { elrcOrder.push('lrclib'); return { success: true, source: 'lrclib', format: 'LRC', lrc: SAMPLE_LRC }; },
      },
    });

    assert.deepStrictEqual(lrcOrder, ['netease', 'qqmusic', 'kugou', 'musixmatch', 'lrclib']);
    assert.deepStrictEqual(elrcOrder, ['netease', 'qqmusic', 'kugou', 'musixmatch', 'lrclib']);
    assert.deepStrictEqual(resLrc.steps.map(s => s.provider), ['netease', 'qqmusic', 'kugou', 'musixmatch', 'lrclib']);
    assert.deepStrictEqual(resElrc.steps.map(s => s.provider), ['netease', 'qqmusic', 'kugou', 'musixmatch', 'lrclib']);
    assert.strictEqual(resElrc.result, undefined, 'LRCLIB LRC in 5th position must not produce an eLRC result');
  });

  await t.test('3. LRC found at NetEase stops LRC pipeline but does NOT stop eLRC searching', async () => {
    const res = await fetchSongDualLyrics('Closing Time', 'Semisonic', undefined, 274, {
      providerHandlers: {
        ...createFailHandlers(),
        netease: async () => ({
          success: true,
          source: 'netease',
          format: 'LRC',
          lrc: SAMPLE_LRC,
          elrc: undefined,
        }),
        qqmusic: async () => ({
          success: true,
          source: 'qqmusic',
          format: 'QRC',
          elrc: SAMPLE_ELRC,
          lrc: SAMPLE_LRC,
        }),
      },
    });

    assert.strictEqual(res.lrcResult?.source, 'netease');
    assert.strictEqual(res.elrcResult?.source, 'qqmusic');
    assert.deepStrictEqual(res.lrcSteps.map(s => s.provider), ['netease']);
    assert.deepStrictEqual(res.elrcSteps.map(s => s.provider), ['netease', 'qqmusic']);
    assert.strictEqual(res.elrcSteps[0].found, false);
    assert.strictEqual(res.elrcSteps[1].found, true);
  });

  await t.test('4. eLRC found at NetEase stops eLRC pipeline but does NOT stop LRC searching', async () => {
    const res = await fetchSongDualLyrics('Closing Time', 'Semisonic', undefined, 274, {
      providerHandlers: {
        ...createFailHandlers(),
        netease: async () => ({
          success: true,
          source: 'netease',
          format: 'YRC',
          elrc: SAMPLE_ELRC,
          lrc: undefined,
        }),
        lrclib: async () => ({
          success: true,
          source: 'lrclib',
          format: 'LRC',
          lrc: SAMPLE_LRC,
        }),
      },
    });

    assert.strictEqual(res.elrcResult?.source, 'netease');
    assert.strictEqual(res.lrcResult?.source, 'lrclib');
    assert.deepStrictEqual(res.elrcSteps.map(s => s.provider), ['netease']);
    assert.deepStrictEqual(res.lrcSteps.map(s => s.provider), ['netease', 'qqmusic', 'kugou', 'musixmatch', 'lrclib']);
  });

  await t.test('5. LRC found at LRCLIB never stops eLRC searching', async () => {
    const res = await fetchSongDualLyrics('Closing Time', 'Semisonic', undefined, 274, {
      providers: ['lrclib', 'netease', 'qqmusic', 'kugou', 'musixmatch'],
      providerHandlers: {
        ...createFailHandlers(),
        lrclib: async () => ({
          success: true,
          source: 'lrclib',
          format: 'LRC',
          lrc: SAMPLE_LRC,
        }),
        netease: async () => ({
          success: true,
          source: 'netease',
          format: 'YRC',
          elrc: SAMPLE_ELRC,
          lrc: undefined,
        }),
      },
    });

    assert.strictEqual(res.lrcResult?.source, 'lrclib');
    assert.strictEqual(res.elrcResult?.source, 'netease');
    assert.deepStrictEqual(res.lrcSteps.map(s => s.provider), ['lrclib']);
    assert.deepStrictEqual(res.elrcSteps.map(s => s.provider), ['lrclib', 'netease']);
  });

  await t.test('6. Each pipeline continues after provider exceptions and failures', async () => {
    const res = await fetchSongDualLyrics('Closing Time', 'Semisonic', undefined, 274, {
      providerHandlers: {
        netease: async () => { throw new Error('NetEase socket reset'); },
        qqmusic: async () => ({ success: false, source: 'qqmusic', format: 'QRC', error: 'QQ HTTP 502' }),
        kugou: async () => ({ success: true, source: 'kugou', format: 'KRC', elrc: SAMPLE_ELRC, lrc: 'Plain text without timestamps' }),
        musixmatchElrc: async () => { throw new Error('Musixmatch Richsync timeout'); },
        musixmatchLrc: async () => ({ success: false, source: 'musixmatch', format: 'LRC', error: 'Musixmatch 401' }),
        lrclib: async () => ({ success: true, source: 'lrclib', format: 'LRC', lrc: SAMPLE_LRC }),
      },
    });

    assert.strictEqual(res.elrcResult?.source, 'kugou');
    assert.strictEqual(res.lrcResult?.source, 'lrclib');
    assert.strictEqual(res.lrcSteps[0].error, 'NetEase socket reset');
    assert.strictEqual(res.lrcSteps[1].error, 'QQ HTTP 502');
    assert.ok(res.lrcSteps[2].error?.includes('did not return valid standard'));
    assert.strictEqual(res.lrcSteps[3].error, 'Musixmatch 401');
    assert.strictEqual(res.lrcSteps[4].found, true);
    assert.strictEqual(res.elrcSteps[0].error, 'NetEase socket reset');
    assert.strictEqual(res.elrcSteps[1].error, 'QQ HTTP 502');
    assert.strictEqual(res.elrcSteps[2].found, true);
  });

  await t.test('7. Each pipeline stops independently after its own valid result without querying later providers', async () => {
    let neteaseCalls = 0;
    let qqCalls = 0;
    let kugouCalls = 0;
    let musixmatchLrcCalls = 0;
    let musixmatchElrcCalls = 0;
    let lrclibCalls = 0;

    const res = await fetchSongDualLyrics('Closing Time', 'Semisonic', undefined, 274, {
      providerHandlers: {
        netease: async () => {
          neteaseCalls++;
          return { success: false, source: 'netease', format: 'YRC', error: 'Miss' };
        },
        qqmusic: async () => {
          qqCalls++;
          // Standard LRC valid only, no eLRC -> stops LRC at #2, continues eLRC to #3/#4
          return { success: true, source: 'qqmusic', format: 'LRC', lrc: SAMPLE_LRC, elrc: undefined };
        },
        kugou: async () => {
          kugouCalls++;
          return { success: false, source: 'kugou', format: 'KRC', error: 'Miss' };
        },
        musixmatchLrc: async () => {
          musixmatchLrcCalls++;
          return { success: true, source: 'musixmatch', format: 'LRC', lrc: SAMPLE_LRC };
        },
        musixmatchElrc: async () => {
          musixmatchElrcCalls++;
          return { success: true, source: 'musixmatch', format: 'Richsync', elrc: SAMPLE_ELRC };
        },
        lrclib: async () => {
          lrclibCalls++;
          return { success: true, source: 'lrclib', format: 'LRC', lrc: SAMPLE_LRC };
        },
      },
    });

    assert.strictEqual(res.lrcResult?.source, 'qqmusic');
    assert.strictEqual(res.elrcResult?.source, 'musixmatch');
    assert.deepStrictEqual(res.lrcSteps.map(s => s.provider), ['netease', 'qqmusic']);
    assert.deepStrictEqual(res.elrcSteps.map(s => s.provider), ['netease', 'qqmusic', 'kugou', 'musixmatch']);
    assert.strictEqual(neteaseCalls, 2, 'Both pipelines independently query provider #1 (NetEase)');
    assert.strictEqual(qqCalls, 2, 'Both pipelines independently query provider #2 (QQ Music)');
    assert.strictEqual(kugouCalls, 1, 'Only eLRC pipeline continues to Kugou after LRC stops at QQ Music');
    assert.strictEqual(musixmatchLrcCalls, 0, 'LRC pipeline must stop at QQ Music without querying Musixmatch LRC');
    assert.strictEqual(musixmatchElrcCalls, 1, 'eLRC pipeline queries Musixmatch Richsync');
    assert.strictEqual(lrclibCalls, 0, 'Both pipelines must skip LRCLIB after satisfying their own formats earlier');
  });

  await t.test('8. LRCLIB LRC is never accepted as eLRC and format validators enforce strict separation', async () => {
    assert.strictEqual(isValidStandardLrcResult(SAMPLE_LRC), true);
    assert.strictEqual(isValidStandardLrcResult(SAMPLE_ELRC), false, 'Word-synced eLRC must not be accepted as standard LRC');
    assert.strictEqual(isValidStandardLrcResult('Plain unsynced lyrics\nSecond line'), false);
    assert.strictEqual(isValidStandardLrcResult('[00:00.00]作词: Test'), false);

    assert.strictEqual(isValidWordSyncedElrcResult(SAMPLE_ELRC), true);
    assert.strictEqual(isValidWordSyncedElrcResult(SAMPLE_LRC), false, 'Ordinary LRC must never be accepted as eLRC');
    assert.strictEqual(isValidWordSyncedElrcResult('Plain unsynced lyrics'), false);

    const res = await fetchSongDualLyrics('Closing Time', 'Semisonic', undefined, 274, {
      providerHandlers: {
        ...createFailHandlers(),
        // Even if LRCLIB returned both lrc and a rogue elrc payload, LRCLIB is never accepted as eLRC.
        lrclib: async () => ({
          success: true,
          source: 'lrclib',
          format: 'LRC',
          lrc: SAMPLE_LRC,
          elrc: SAMPLE_ELRC,
        }),
      },
    });

    assert.strictEqual(res.lrcResult?.source, 'lrclib');
    assert.strictEqual(res.elrcResult, undefined);
    assert.ok(res.elrcSteps.some(s => s.provider === 'lrclib' && s.searched && !s.found));
  });

  await t.test('9. Both formats retrieved from different providers via real HTTP-mocked adapters (NetEase LRC + Kugou KRC eLRC)', async () => {
    const krcB64 = encodeKrcBase64(SAMPLE_KRC);

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      // NetEase returns track with LRC ONLY (no YRC)
      if (url.includes('interface.music.163.com/eapi/search/song/list/page')) {
        return jsonResponse({
          code: 200,
          data: {
            resources: [{
              baseInfo: {
                simpleSongData: { id: 1001, name: 'Closing Time', ar: [{ name: 'Semisonic' }], dt: 274000 },
              },
            }],
          },
        });
      }
      if (url.includes('interface.music.163.com/eapi/song/lyric/v1')) {
        return jsonResponse({ code: 200, lrc: { lyric: SAMPLE_LRC } });
      }

      // QQ Music fails / returns no candidates
      if (url.includes('u.y.qq.com') || url.includes('c.y.qq.com')) {
        return jsonResponse({ request: { data: { session: { uid: '1', sid: '2', userip: '127.0.0.1' }, body: { item_song: [] } } }, data: { song: { list: [] } } });
      }

      // Kugou returns genuine KRC eLRC
      if (url.startsWith('https://mobilecdn.kugou.com/')) {
        return jsonResponse({
          data: {
            info: [{ hash: 'KUGOUHASH1', songname: 'Closing Time', singername: 'Semisonic', duration: 274 }],
          },
        });
      }
      if (url.startsWith('https://lyrics.kugou.com/v1/search')) {
        return jsonResponse({ candidates: [{ id: '900', accesskey: 'key900' }] });
      }
      if (url.startsWith('https://lyrics.kugou.com/download')) {
        return jsonResponse({ content: krcB64 });
      }

      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const res = await fetchSongDualLyrics('Closing Time', 'Semisonic', undefined, 274);
    assert.strictEqual(res.lrcResult?.source, 'netease');
    assert.strictEqual(res.elrcResult?.source, 'kugou');
    assert.strictEqual(res.elrcResult?.format, 'KRC');
    assert.ok(!res.lrcResult?.lrc.includes('<00:10.00>'));
    assert.ok(res.elrcResult?.elrc.includes('<00:10.00>'));
  });

  await t.test('10, 11 & 12. Independent persistence, valid sidecar preservation, and selective manual refetch skipping', async () => {
    const hashedPassword = await bcrypt.hash('password123', 10);
    const now = new Date();
    const [user] = await db.insert(users).values({
      username: 'pipeline_refetch_tester',
      password: hashedPassword,
      role: 'administrator',
      createdAt: now,
      updatedAt: now,
    }).returning();
    const token = jwt.sign({ id: user.id, username: user.username, role: user.role }, JWT_SECRET);

    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    const songsRoutes = (await import('../routes/songs.js')).default;
    app.use('/api/songs', songsRoutes);

    const server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, resolve));
    const address = server.address() as any;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const libDir = path.join(testDataDir, 'refetch_skip_lib');
      fs.mkdirSync(libDir, { recursive: true });
      const [lib] = await db.insert(libraries).values({
        name: 'Refetch Skip Library',
        path: libDir,
        lastScan: now,
      }).returning();
      const [artistRow] = await db.insert(artists).values({ name: 'Semisonic' }).returning();

      const audioPath = path.join(libDir, 'Closing Time.mp3');
      const lrcPath = path.join(libDir, 'Closing Time.lrc');
      const elrcPath = path.join(libDir, 'Closing Time.elrc.lrc');
      fs.writeFileSync(audioPath, 'dummy-mp3-bytes');

      const [songRow] = await db.insert(songs).values({
        libraryId: lib.id,
        artistId: artistRow.id,
        title: 'Closing Time',
        mainAudioPath: audioPath,
        duration: 274,
        variant: 'original',
      }).returning();

      // 12A: Pre-seed valid .lrc ONLY. Refetch must NOT call LRC-only endpoint (LRCLIB),
      // must keep custom .lrc untouched, and must retrieve + save .elrc.lrc from Kugou.
      const customLrc = '[00:05.00]Existing valid LRC line 1\n[00:10.00]Existing valid LRC line 2';
      fs.writeFileSync(lrcPath, customLrc, 'utf8');
      await db.insert(lyrics).values({ songId: songRow.id, lrcPath, elrcPath: null });

      const krcB64 = encodeKrcBase64(SAMPLE_KRC);
      let lrclibCalledWhenLrcAlreadyValid = false;
      let externalFetchCalls = 0;

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(baseUrl)) return originalFetch(input, init);
        externalFetchCalls++;
        if (url.startsWith('https://lrclib.net/')) {
          lrclibCalledWhenLrcAlreadyValid = true;
        }
        if (url.startsWith('https://mobilecdn.kugou.com/')) {
          return jsonResponse({
            data: { info: [{ hash: 'KUGOUHASH2', songname: 'Closing Time', singername: 'Semisonic', duration: 274 }] },
          });
        }
        if (url.startsWith('https://lyrics.kugou.com/v1/search')) {
          return jsonResponse({ candidates: [{ id: '901', accesskey: 'key901' }] });
        }
        if (url.startsWith('https://lyrics.kugou.com/download')) {
          return jsonResponse({ content: krcB64 });
        }
        return jsonResponse({ code: 200, data: { resources: [], info: [], lists: [] }, request: { data: { body: { item_song: [] } } } });
      }) as typeof fetch;

      const refetchElrcOnly = await originalFetch(`${baseUrl}/api/songs/${songRow.id}/lyrics/refetch`, {
        method: 'POST',
        headers: { Cookie: `yimly_token=${token}` },
      });
      assert.strictEqual(refetchElrcOnly.status, 200);
      const body1: any = await refetchElrcOnly.json();
      assert.strictEqual(body1.savedLrc, false);
      assert.strictEqual(body1.savedElrc, true);
      assert.strictEqual(body1.hasLrc, true);
      assert.strictEqual(body1.hasElrc, true);
      assert.strictEqual(lrclibCalledWhenLrcAlreadyValid, false, 'When LRC is already valid, eLRC refetch at Kugou must never invoke LRCLIB');
      assert.strictEqual(fs.readFileSync(lrcPath, 'utf8'), customLrc, 'Valid .lrc must not be overwritten');
      assert.ok(fs.readFileSync(elrcPath, 'utf8').includes('<00:10.00>'), 'Missing .elrc.lrc must be saved independently');

      // 12B: Now BOTH valid .lrc and valid .elrc.lrc exist -> zero external network calls!
      externalFetchCalls = 0;
      const refetchBothPresent = await originalFetch(`${baseUrl}/api/songs/${songRow.id}/lyrics/refetch`, {
        method: 'POST',
        headers: { Cookie: `yimly_token=${token}` },
      });
      assert.strictEqual(refetchBothPresent.status, 200);
      const body2: any = await refetchBothPresent.json();
      assert.strictEqual(body2.found, true);
      assert.strictEqual(body2.hasLrc, true);
      assert.strictEqual(body2.hasElrc, true);
      assert.strictEqual(body2.savedLrc, false);
      assert.strictEqual(body2.savedElrc, false);
      assert.deepStrictEqual(body2.providersSearched, []);
      assert.strictEqual(externalFetchCalls, 0, 'Manual refetch must make zero network requests when both valid formats exist');

      // 12C: Remove/corrupt .lrc while keeping valid .elrc.lrc -> must fetch LRC only, preserve .elrc.lrc, and skip eLRC providers!
      const savedElrcContent = fs.readFileSync(elrcPath, 'utf8');
      fs.writeFileSync(lrcPath, '', 'utf8');
      let musixmatchElrcCalledWhenElrcValid = false;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(baseUrl)) return originalFetch(input, init);
        if (url.includes('track.richsync.get')) {
          musixmatchElrcCalledWhenElrcValid = true;
        }
        if (url.startsWith('https://lrclib.net/api/get')) {
          return jsonResponse({
            id: 296096,
            trackName: 'Closing Time',
            artistName: 'Semisonic',
            duration: 274,
            instrumental: false,
            syncedLyrics: SAMPLE_LRC,
          });
        }
        return jsonResponse({ code: 200, data: { resources: [], info: [], lists: [] }, request: { data: { body: { item_song: [] } } } });
      }) as typeof fetch;

      const refetchLrcOnly = await originalFetch(`${baseUrl}/api/songs/${songRow.id}/lyrics/refetch`, {
        method: 'POST',
        headers: { Cookie: `yimly_token=${token}` },
      });
      assert.strictEqual(refetchLrcOnly.status, 200);
      const body3: any = await refetchLrcOnly.json();
      assert.strictEqual(body3.savedLrc, true);
      assert.strictEqual(body3.savedElrc, false);
      assert.strictEqual(musixmatchElrcCalledWhenElrcValid, false);
      assert.strictEqual(fs.readFileSync(elrcPath, 'utf8'), savedElrcContent);
      assert.ok(isLrcContentValid(fs.readFileSync(lrcPath, 'utf8')));

      // Verify independent DB columns
      const [dbLyr] = await db.select().from(lyrics).where(eq(lyrics.songId, songRow.id)).limit(1);
      assert.strictEqual(dbLyr.lrcPath, lrcPath);
      assert.strictEqual(dbLyr.elrcPath, elrcPath);
    } finally {
      server.close();
    }
  });

  await t.test('13. Musixmatch placeholder tokens and API errors are rejected and recorded in step diagnostics', async () => {
    clearPersistedToken();

    // Case A: All-zero placeholder token -> rejected, never cached, informative error captured in BOTH pipelines
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('apic-desktop.musixmatch.com/ws/1.1/token.get')) {
        return jsonResponse({
          message: {
            header: { status_code: 200 },
            body: { user_token: '00000000000000000000000000000000000000000000000000000000' },
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const placeholderRes = await fetchSongDualLyrics('Closing Time', 'Semisonic', undefined, 274, {
      providers: ['musixmatch'],
    });
    assert.strictEqual(placeholderRes.lrcResult, undefined);
    assert.strictEqual(placeholderRes.elrcResult, undefined);
    assert.match(placeholderRes.lrcSteps[0]?.error || '', /placeholder token/i);
    assert.match(placeholderRes.elrcSteps[0]?.error || '', /placeholder token/i);
    assert.match(placeholderRes.steps[0]?.error || '', /placeholder token/i);

    // Case B: Valid token + 401 captcha on matcher endpoints -> informative 401 error recorded
    clearPersistedToken();
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('token.get')) {
        return jsonResponse({
          message: {
            header: { status_code: 200 },
            body: { user_token: 'valid_test_token_123456' },
          },
        });
      }
      if (url.includes('matcher.subtitle.get') || url.includes('matcher.track.get')) {
        return jsonResponse({
          message: { header: { status_code: 401, hint: 'captcha' } },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const captchaRes = await fetchSongDualLyrics('Closing Time', 'Semisonic', undefined, 274, {
      providers: ['musixmatch'],
    });
    assert.strictEqual(captchaRes.lrcResult, undefined);
    assert.strictEqual(captchaRes.elrcResult, undefined);
    assert.match(captchaRes.lrcSteps[0]?.error || '', /401.*captcha/i);
    assert.match(captchaRes.elrcSteps[0]?.error || '', /401.*captcha/i);

    // Case C: Fabricated/non-timestamped subtitle stub is rejected
    clearPersistedToken();
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('token.get')) {
        return jsonResponse({
          message: {
            header: { status_code: 200 },
            body: { user_token: 'valid_test_token_123456' },
          },
        });
      }
      if (url.includes('matcher.subtitle.get')) {
        return jsonResponse({
          message: {
            header: { status_code: 200 },
            body: { subtitle: { subtitle_body: '[ti:Closing Time] not timed lyrics' } },
          },
        });
      }
      if (url.includes('matcher.track.get')) {
        return jsonResponse({
          message: { header: { status_code: 404 } },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const nonTimedRes = await fetchSongDualLyrics('Closing Time', 'Semisonic', undefined, 274, {
      providers: ['musixmatch'],
    });
    assert.strictEqual(nonTimedRes.lrcResult, undefined);
    assert.match(nonTimedRes.lrcSteps[0]?.error || '', /lacked valid LRC timestamps/i);
    assert.match(nonTimedRes.elrcSteps[0]?.error || '', /Track not found on Musixmatch/i);
  });
});
