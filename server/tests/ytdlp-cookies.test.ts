import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'http';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import fs from 'fs';
import path from 'path';

const testDataDir = path.resolve(process.cwd(), 'data/test_ytdlp_cookies_isolated');
if (fs.existsSync(testDataDir)) {
  fs.rmSync(testDataDir, { recursive: true, force: true });
}
fs.mkdirSync(testDataDir, { recursive: true });
process.env.DATA_DIR = testDataDir;
process.env.NODE_ENV = 'test';

const isolatedCookiesPath = path.join(testDataDir, 'yt-dlp', 'cookies.txt');
process.env.YTDLP_COOKIES_PATH = isolatedCookiesPath;

const DETERMINISTIC_TEST_JWT_SECRET = 'yimly_deterministic_test_jwt_secret_ci_only_32_bytes_safe';
process.env.JWT_SECRET = process.env.JWT_SECRET || DETERMINISTIC_TEST_JWT_SECRET;
const JWT_SECRET = process.env.JWT_SECRET;

const dbModule = await import('../db/index.js');
await dbModule.setupDatabase();

const { db } = dbModule;
const { users } = await import('../db/schema.js');
const cookiesLib = await import('../lib/ytdlp-cookies.js');
const {
  DownloadQueueManager,
  buildYtDlpAudioDownloadArgs,
  sanitizeErrorMessage,
} = await import('../lib/download-queue.js');
const { buildYtDlpMetadataArgs } = await import('../routes/downloader.js');
const downloaderRoutes = (await import('../routes/downloader.js')).default;
const { searchYouTubeCandidates } = await import('../lib/youtube-matcher.js');
const { validateAndCanonicalizeYouTubeUrl } = await import('../lib/url-validator.js');

const VALID_NETSCAPE_COOKIES = [
  '# Netscape HTTP Cookie File',
  '# https://curl.haxx.se/rfc/cookie_spec.html',
  '.youtube.com\tTRUE\t/\tTRUE\t1893456000\tSAPISID\tSECRET_SAPISID_TOKEN_ABC123',
  '#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t1893456000.5\t__Secure-1PSID\tSECRET_1PSID_VALUE_XYZ789',
  'music.youtube.com\tFALSE\t/\tTRUE\t0\tPREF\tSECRET_PREF_VALUE_456',
  '',
].join('\n');

const REPLACEMENT_NETSCAPE_COOKIES = [
  '# Netscape HTTP Cookie File',
  '.youtube.com\tTRUE\t/\tTRUE\t1893456000\tSID\tSECRET_REPLACEMENT_TOKEN_999',
  '',
].join('\n');

test('yt-dlp persistent YouTube cookies audit & integration suite', async (suite) => {
  const now = new Date();
  const hashedPassword = await bcrypt.hash('password123', 10);

  const [adminUser] = await db.insert(users).values({
    username: 'cookies_admin',
    password: hashedPassword,
    role: 'administrator',
    createdAt: now,
    updatedAt: now,
  }).returning();

  const [regularUser] = await db.insert(users).values({
    username: 'cookies_regular_user',
    password: hashedPassword,
    role: 'user',
    createdAt: now,
    updatedAt: now,
  }).returning();

  const adminToken = jwt.sign({ id: adminUser.id, username: adminUser.username, role: adminUser.role }, JWT_SECRET);
  const userToken = jwt.sign({ id: regularUser.id, username: regularUser.username, role: regularUser.role }, JWT_SECRET);

  const app = express();
  app.use(
    '/api/downloader/cookies',
    express.json({ limit: '5mb' }),
    express.text({ type: ['text/plain', 'text/*'], limit: '5mb' })
  );
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/downloader', downloaderRoutes);

  let server: http.Server;
  let baseUrl: string;

  await new Promise<void>((resolve) => {
    server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as any;
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  suite.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await dbModule.checkpointAndCloseDatabase();
    if (fs.existsSync(testDataDir)) {
      fs.rmSync(testDataDir, { recursive: true, force: true });
    }
  });

  await suite.test('1. Missing cookies.txt omits --cookies across all yt-dlp builders', () => {
    if (fs.existsSync(isolatedCookiesPath)) fs.unlinkSync(isolatedCookiesPath);

    const status = cookiesLib.getYtDlpCookiesStatus();
    assert.strictEqual(status.configured, false);
    assert.strictEqual(status.exists, false);
    assert.strictEqual(status.readable, false);
    assert.strictEqual(status.validFormat, false);
    assert.deepEqual(cookiesLib.getYtDlpCookieArgs(), []);

    const audioArgs = buildYtDlpAudioDownloadArgs({
      audioFormat: 'mp3',
      quality: '320k',
      outputTemplate: '/tmp/out.%(ext)s',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    });
    assert.strictEqual(audioArgs.includes('--cookies'), false);
    assert.strictEqual(audioArgs[audioArgs.indexOf('--js-runtimes') + 1], 'node');
    assert.strictEqual(audioArgs.includes('--extractor-args'), false);
    assert.strictEqual(audioArgs.some((a) => a.includes('player_client')), false);

    const singleMetaArgs = buildYtDlpMetadataArgs('https://www.youtube.com/watch?v=dQw4w9WgXcQ', false);
    assert.strictEqual(singleMetaArgs.includes('--cookies'), false);
    assert.strictEqual(singleMetaArgs[singleMetaArgs.indexOf('--js-runtimes') + 1], 'node');
    assert.strictEqual(singleMetaArgs.includes('--extractor-args'), false);

    const playlistMetaArgs = buildYtDlpMetadataArgs('https://www.youtube.com/playlist?list=PL1234567890', true);
    assert.strictEqual(playlistMetaArgs.includes('--cookies'), false);
    assert.strictEqual(playlistMetaArgs[playlistMetaArgs.indexOf('--js-runtimes') + 1], 'node');
    assert.strictEqual(playlistMetaArgs.includes('--extractor-args'), false);
  });

  await suite.test('2. Valid Netscape cookies.txt enables --cookies across all yt-dlp paths without player_client overrides', () => {
    const saveRes = cookiesLib.saveYtDlpCookies(VALID_NETSCAPE_COOKIES);
    assert.strictEqual(saveRes.success, true);
    assert.strictEqual(saveRes.status.configured, true);
    assert.strictEqual(saveRes.status.exists, true);
    assert.strictEqual(saveRes.status.readable, true);
    assert.strictEqual(saveRes.status.validFormat, true);
    assert.strictEqual(saveRes.status.cookieCount, 3);
    assert.ok(saveRes.status.updatedAt);

    // Ensure every yt-dlp invocation path adds --cookies <path> and preserves --js-runtimes node
    const audioArgs = buildYtDlpAudioDownloadArgs({
      audioFormat: 'mp3',
      quality: '320k',
      outputTemplate: '/tmp/out.%(ext)s',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    });
    const audioCookieIdx = audioArgs.indexOf('--cookies');
    assert.notStrictEqual(audioCookieIdx, -1, 'Audio download args must include --cookies');
    assert.strictEqual(audioArgs[audioCookieIdx + 1], isolatedCookiesPath);
    assert.strictEqual(audioArgs[audioArgs.indexOf('--js-runtimes') + 1], 'node');
    assert.strictEqual(audioArgs.includes('--extractor-args'), false);
    assert.strictEqual(audioArgs.some((a) => a.includes('player_client')), false);

    const singleMetaArgs = buildYtDlpMetadataArgs('https://www.youtube.com/watch?v=dQw4w9WgXcQ', false);
    const singleCookieIdx = singleMetaArgs.indexOf('--cookies');
    assert.notStrictEqual(singleCookieIdx, -1, 'Single track metadata args must include --cookies');
    assert.strictEqual(singleMetaArgs[singleCookieIdx + 1], isolatedCookiesPath);
    assert.strictEqual(singleMetaArgs[singleMetaArgs.indexOf('--js-runtimes') + 1], 'node');
    assert.strictEqual(singleMetaArgs.includes('--extractor-args'), false);

    const playlistMetaArgs = buildYtDlpMetadataArgs('https://www.youtube.com/playlist?list=PL1234567890', true);
    const plCookieIdx = playlistMetaArgs.indexOf('--cookies');
    assert.notStrictEqual(plCookieIdx, -1, 'Playlist metadata args must include --cookies');
    assert.strictEqual(playlistMetaArgs[plCookieIdx + 1], isolatedCookiesPath);
    assert.strictEqual(playlistMetaArgs[playlistMetaArgs.indexOf('--js-runtimes') + 1], 'node');
    assert.strictEqual(playlistMetaArgs.includes('--extractor-args'), false);
  });

  await suite.test('3. Startup directory initialization never overwrites existing valid cookies', async () => {
    const beforeContent = fs.readFileSync(isolatedCookiesPath, 'utf-8');
    const manager = new DownloadQueueManager();
    await manager.init();
    const afterContent = fs.readFileSync(isolatedCookiesPath, 'utf-8');
    assert.strictEqual(afterContent, beforeContent, 'Startup init must not overwrite existing cookies.txt');
  });

  await suite.test('4. Invalid Netscape cookie formats are rejected and ignored safely without destroying existing cookies', () => {
    const invalidInputs = [
      '',
      '# Netscape HTTP Cookie File\n# comments only\n',
      '{"cookies": [{"name": "SID", "value": "SECRET_JSON_VALUE"}]}',
      '<html><body>not cookies</body></html>',
      '.youtube.com\tTRUE\t/\tTRUE\tnotanumber\tSID\tSECRET_BAD_EXPIRY',
      '.youtube.com\tMAYBE\t/\tTRUE\t1893456000\tSID\tSECRET_BAD_SUBDOMAIN',
      '.youtube.com\tTRUE\tnoslash\tTRUE\t1893456000\tSID\tSECRET_BAD_PATH',
      'only\tfour\tcolumns\there',
      'a\0b',
    ];

    for (const bad of invalidInputs) {
      const validation = cookiesLib.validateNetscapeCookiesContent(bad);
      assert.strictEqual(validation.valid, false);
      assert.strictEqual(validation.error?.includes('SECRET_'), false, 'Validation errors must never echo cookie values');

      const saveAttempt = cookiesLib.saveYtDlpCookies(bad);
      assert.strictEqual(saveAttempt.success, false);
      assert.strictEqual(saveAttempt.status.configured, true, 'Existing valid cookies must remain intact on failed replacement');
    }

    // Also verify invalid on-disk cookies file is ignored by getYtDlpCookieArgs
    const badPath = path.join(testDataDir, 'bad-cookies.txt');
    fs.writeFileSync(badPath, '{"not": "netscape"}', 'utf-8');
    const badStatus = cookiesLib.getYtDlpCookiesStatus(badPath);
    assert.strictEqual(badStatus.exists, true);
    assert.strictEqual(badStatus.readable, true);
    assert.strictEqual(badStatus.validFormat, false);
    assert.strictEqual(badStatus.configured, false);
    assert.deepEqual(cookiesLib.getYtDlpCookieArgs(badPath), []);
    fs.unlinkSync(badPath);
  });

  await suite.test('5. Unreadable cookie paths are detected and omitted safely', () => {
    const dirAsCookiePath = path.join(testDataDir, 'dir-instead-of-file');
    fs.mkdirSync(dirAsCookiePath, { recursive: true });
    const dirStatus = cookiesLib.getYtDlpCookiesStatus(dirAsCookiePath);
    assert.strictEqual(dirStatus.configured, false);
    assert.strictEqual(dirStatus.readable, false);
    assert.deepEqual(cookiesLib.getYtDlpCookieArgs(dirAsCookiePath), []);
    fs.rmSync(dirAsCookiePath, { recursive: true, force: true });

    // Test chmod 000 when running non-root
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const unreadablePath = path.join(testDataDir, 'unreadable-cookies.txt');
      fs.writeFileSync(unreadablePath, VALID_NETSCAPE_COOKIES, { mode: 0o600 });
      fs.chmodSync(unreadablePath, 0o000);
      const status = cookiesLib.getYtDlpCookiesStatus(unreadablePath);
      assert.strictEqual(status.exists, true);
      assert.strictEqual(status.readable, false);
      assert.strictEqual(status.configured, false);
      assert.deepEqual(cookiesLib.getYtDlpCookieArgs(unreadablePath), []);
      fs.chmodSync(unreadablePath, 0o600);
      fs.unlinkSync(unreadablePath);
    }
  });

  await suite.test('6. Admin-only API endpoints enforce RBAC, manage lifecycle, and never leak cookie contents', async () => {
    // Capture console output during API calls to ensure zero secret leakage
    const capturedLogs: string[] = [];
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;
    console.log = (...args: any[]) => capturedLogs.push(args.map(String).join(' '));
    console.warn = (...args: any[]) => capturedLogs.push(args.map(String).join(' '));
    console.error = (...args: any[]) => capturedLogs.push(args.map(String).join(' '));

    try {
      // Unauthenticated -> 401
      const unauthGet = await fetch(`${baseUrl}/api/downloader/cookies`);
      assert.strictEqual(unauthGet.status, 401);

      // Non-admin user -> 403
      const userGet = await fetch(`${baseUrl}/api/downloader/cookies`, {
        headers: { Authorization: `Bearer ${userToken}` },
      });
      assert.strictEqual(userGet.status, 403);

      const userPost = await fetch(`${baseUrl}/api/downloader/cookies`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${userToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ content: VALID_NETSCAPE_COOKIES }),
      });
      assert.strictEqual(userPost.status, 403);

      const userDelete = await fetch(`${baseUrl}/api/downloader/cookies`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${userToken}` },
      });
      assert.strictEqual(userDelete.status, 403);

      // Admin DELETE to start clean
      const initDel = await fetch(`${baseUrl}/api/downloader/cookies`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.strictEqual(initDel.status, 200);

      // Admin GET when unconfigured
      const getEmpty = await fetch(`${baseUrl}/api/downloader/cookies`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.strictEqual(getEmpty.status, 200);
      const emptyBody = await getEmpty.json();
      assert.strictEqual(emptyBody.configured, false);
      assert.strictEqual(emptyBody.exists, false);

      // Admin POST invalid JSON payload -> 400
      const postBad = await fetch(`${baseUrl}/api/downloader/cookies`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ content: 'invalid cookie content SECRET_SHOULD_NOT_LEAK' }),
      });
      assert.strictEqual(postBad.status, 400);
      const badText = await postBad.text();
      assert.strictEqual(badText.includes('SECRET_SHOULD_NOT_LEAK'), false);

      // Admin POST valid JSON payload -> 200
      const postGood = await fetch(`${baseUrl}/api/downloader/cookies`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ content: VALID_NETSCAPE_COOKIES }),
      });
      assert.strictEqual(postGood.status, 200);
      const postGoodJson = await postGood.json();
      assert.strictEqual(postGoodJson.status.configured, true);
      assert.strictEqual(postGoodJson.status.cookieCount, 3);
      assert.strictEqual(JSON.stringify(postGoodJson).includes('SECRET_SAPISID_TOKEN_ABC123'), false);
      assert.strictEqual(JSON.stringify(postGoodJson).includes('SECRET_1PSID_VALUE_XYZ789'), false);

      // Admin PUT text/plain replacement -> 200
      const putReplace = await fetch(`${baseUrl}/api/downloader/cookies`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'text/plain',
        },
        body: REPLACEMENT_NETSCAPE_COOKIES,
      });
      assert.strictEqual(putReplace.status, 200);
      const putJson = await putReplace.json();
      assert.strictEqual(putJson.status.configured, true);
      assert.strictEqual(putJson.status.cookieCount, 1);
      assert.strictEqual(JSON.stringify(putJson).includes('SECRET_REPLACEMENT_TOKEN_999'), false);

      // Admin GET never exposes cookie values
      const getConfigured = await fetch(`${baseUrl}/api/downloader/cookies`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.strictEqual(getConfigured.status, 200);
      const configuredText = await getConfigured.text();
      assert.strictEqual(configuredText.includes('SECRET_'), false);
      assert.strictEqual(configuredText.includes('SAPISID'), false);

      // Admin DELETE -> 200 and removes file
      const delRes = await fetch(`${baseUrl}/api/downloader/cookies`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.strictEqual(delRes.status, 200);
      const delJson = await delRes.json();
      assert.strictEqual(delJson.status.configured, false);
      assert.strictEqual(delJson.status.exists, false);
      assert.strictEqual(fs.existsSync(isolatedCookiesPath), false);

      const allLogs = capturedLogs.join('\n');
      assert.strictEqual(allLogs.includes('SECRET_'), false, 'Console logs must never expose cookie values');
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
    }
  });

  await suite.test('7. Error sanitization scrubs cookie paths and headers while preserving YouTube URLs', () => {
    const rawMsg = 'Command failed: /usr/local/bin/yt-dlp --cookies /data/yt-dlp/cookies.txt https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    const rawStderr = 'Cookie: SAPISID=SECRET_TOKEN_XYZ\nERROR: [youtube] dQw4w9WgXcQ: Sign in to confirm your age at https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    const sanitized = sanitizeErrorMessage(rawMsg, rawStderr);
    assert.ok(sanitized.includes('https://www.youtube.com/watch?v=dQw4w9WgXcQ'));
    assert.strictEqual(sanitized.includes('/data/yt-dlp/cookies.txt'), false);
    assert.strictEqual(sanitized.includes('SECRET_TOKEN_XYZ'), false);
  });

  await suite.test('8. Persistent storage & Docker configuration are wired for /data/yt-dlp/cookies.txt', () => {
    const composeContent = fs.readFileSync(path.resolve(process.cwd(), 'compose.yaml'), 'utf-8');
    assert.ok(composeContent.includes('YTDLP_COOKIES_PATH=${YTDLP_COOKIES_PATH:-/data/yt-dlp/cookies.txt}'));
    assert.ok(composeContent.includes('${DATA_PATH:-./data}/yt-dlp:/data/yt-dlp'));
    assert.ok(composeContent.includes('${DATA_PATH:-./data}:/app/data'));
    assert.ok(composeContent.includes('${MEDIA_PATH:-./media}:/media'));

    const dockerfileContent = fs.readFileSync(path.resolve(process.cwd(), 'Dockerfile'), 'utf-8');
    assert.ok(dockerfileContent.includes('ENV YTDLP_COOKIES_PATH=/data/yt-dlp/cookies.txt'));
    assert.ok(dockerfileContent.includes('/data/yt-dlp'));

    const envExampleContent = fs.readFileSync(path.resolve(process.cwd(), '.env.example'), 'utf-8');
    assert.ok(envExampleContent.includes('YTDLP_COOKIES_PATH=/data/yt-dlp/cookies.txt'));

    const gitignoreContent = fs.readFileSync(path.resolve(process.cwd(), '.gitignore'), 'utf-8');
    assert.ok(gitignoreContent.includes('cookies.txt'));

    const dockerignoreContent = fs.readFileSync(path.resolve(process.cwd(), '.dockerignore'), 'utf-8');
    assert.ok(dockerignoreContent.includes('cookies.txt'));

    const origEnv = process.env.YTDLP_COOKIES_PATH;
    const origNodeEnv = process.env.NODE_ENV;
    try {
      delete process.env.YTDLP_COOKIES_PATH;
      process.env.NODE_ENV = 'production';
      assert.strictEqual(cookiesLib.getYtDlpCookiesPath(), '/data/yt-dlp/cookies.txt');
    } finally {
      if (origEnv !== undefined) process.env.YTDLP_COOKIES_PATH = origEnv;
      else delete process.env.YTDLP_COOKIES_PATH;
      if (origNodeEnv !== undefined) process.env.NODE_ENV = origNodeEnv;
      else delete process.env.NODE_ENV;
    }
  });

  await suite.test('9. YouTube Music remains primary search source with YouTube fallback and URL support', async () => {
    const originalFetch = globalThis.fetch;
    const fetchUrls: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      fetchUrls.push(url);
      if (url.includes('music.youtube.com')) {
        return new Response(JSON.stringify({
          contents: {
            tabbedSearchResultsRenderer: {
              tabs: [{
                tabRenderer: {
                  content: {
                    sectionListRenderer: {
                      contents: [{
                        musicShelfRenderer: {
                          contents: [{
                            musicResponsiveListItemRenderer: {
                              playlistItemData: { videoId: 'dQw4w9WgXcQ' },
                              flexColumns: [
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: { runs: [{ text: 'Never Gonna Give You Up' }] },
                                  },
                                },
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: {
                                      runs: [{
                                        text: 'Rick Astley',
                                        navigationEndpoint: {
                                          browseEndpoint: {
                                            browseEndpointContextSupportedConfigs: {
                                              browseEndpointContextMusicConfig: {
                                                pageType: 'MUSIC_PAGE_TYPE_ARTIST',
                                              },
                                            },
                                          },
                                        },
                                      }],
                                    },
                                  },
                                },
                              ],
                              fixedColumns: [
                                {
                                  musicResponsiveListItemFixedColumnRenderer: {
                                    text: { runs: [{ text: '3:33' }] },
                                  },
                                },
                              ],
                            },
                          }],
                        },
                      }],
                    },
                  },
                },
              }],
            },
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        contents: {
          twoColumnSearchResultsRenderer: {
            primaryContents: {
              sectionListRenderer: {
                contents: [{
                  itemSectionRenderer: {
                    contents: [{
                      videoRenderer: {
                        videoId: 'fallbackVid01',
                        title: { runs: [{ text: 'Never Gonna Give You Up (Fallback)' }] },
                        ownerText: { runs: [{ text: 'Rick Astley' }] },
                        lengthText: { simpleText: '3:33' },
                      },
                    }],
                  },
                }],
              },
            },
          },
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    try {
      const candidates = await searchYouTubeCandidates('Rick Astley - Never Gonna Give You Up');
      assert.ok(fetchUrls[0]?.includes('music.youtube.com'), 'YouTube Music must be queried first');
      assert.ok(fetchUrls.some((u) => u.includes('www.youtube.com')), 'YouTube InnerTube must remain available as fallback/enrichment');
      assert.ok(candidates.some((c) => c.id === 'dQw4w9WgXcQ'));
      assert.ok(candidates.some((c) => c.id === 'fallbackVid01'));

      const ytmUrl = validateAndCanonicalizeYouTubeUrl('https://music.youtube.com/watch?v=dQw4w9WgXcQ');
      assert.strictEqual(ytmUrl.valid, true);
      assert.strictEqual(ytmUrl.canonicalUrl, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
