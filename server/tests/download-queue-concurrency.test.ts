import test from 'node:test';
import assert from 'node:assert/strict';
import { DownloadQueueManager, buildYtDlpAudioDownloadArgs } from '../lib/download-queue.js';
import { buildYtDlpMetadataArgs } from '../routes/downloader.js';
import { ProcessingQueueManager } from '../lib/processing-queue.js';
import type { ProcessSongRequest } from '../lib/song-processor.js';
import { isPublicRoute } from '../middleware/auth.js';

test('download queue never allows concurrency above one', () => {
  const queue = new DownloadQueueManager();

  assert.strictEqual(queue.getConcurrency(), 1, 'Default concurrency must be serial');
  queue.setConcurrency(16);
  assert.strictEqual(queue.getConcurrency(), 1, 'Legacy or UI concurrency changes must not raise the global limit');
  queue.setConcurrency(0);
  assert.strictEqual(queue.getConcurrency(), 1, 'Invalid concurrency changes must not break the serial limit');
});


test('processing queue runs complete song pipelines serially', async () => {
  let active = 0;
  let maximumActive = 0;
  const events: string[] = [];

  const processor = async (request: ProcessSongRequest) => {
    active++;
    maximumActive = Math.max(maximumActive, active);
    events.push(`start:${request.downloadTrackId}`);
    await new Promise<void>(resolve => setImmediate(resolve));
    events.push(`finish:${request.downloadTrackId}`);
    active--;
  };

  const queue = new ProcessingQueueManager(processor);
  const request = (id: string): ProcessSongRequest => ({
    downloadTrackId: id,
    originalAudioPath: `/tmp/${id}.mp3`,
    libraryId: 1,
    title: id,
    artist: 'Test Artist',
  });

  await Promise.all([queue.enqueue(request('one')), queue.enqueue(request('two')), queue.enqueue(request('three'))]);

  assert.equal(maximumActive, 1, 'No two song processing pipelines may overlap');
  assert.deepEqual(events, [
    'start:one', 'finish:one',
    'start:two', 'finish:two',
    'start:three', 'finish:three',
  ]);
});

test('public route exemptions reject lyric offset writes but allow scoped guest queue validation', () => {
  const req = (method: string, url: string) => ({
    method,
    originalUrl: url,
    url,
  }) as any;

  assert.equal(isPublicRoute(req('PUT', '/api/songs/12/lyrics/offset')), false);
  assert.equal(isPublicRoute(req('POST', '/api/karaoke/sessions/session-123/queue')), true);
  assert.equal(isPublicRoute(req('DELETE', '/api/karaoke/sessions/session-123/queue/42')), true);
  assert.equal(isPublicRoute(req('DELETE', '/api/karaoke/sessions/session-123/queue/not-a-number')), false);
  assert.equal(isPublicRoute(req('POST', '/api/karaoke/sessions/session-123/delete')), false);
});


test('processing queue settles every enqueue when a track ID is repeated', async () => {
  let active = 0;
  let maximumActive = 0;
  let completed = 0;

  const processor = async () => {
    active++;
    maximumActive = Math.max(maximumActive, active);
    await new Promise<void>(resolve => setImmediate(resolve));
    active--;
    completed++;
  };

  const queue = new ProcessingQueueManager(processor);
  const request: ProcessSongRequest = {
    downloadTrackId: 'same-track',
    originalAudioPath: '/tmp/same-track.mp3',
    libraryId: 1,
    title: 'Same Track',
    artist: 'Test Artist',
  };

  await Promise.all([queue.enqueue(request), queue.enqueue(request)]);

  assert.equal(completed, 2, 'Both queued entries must complete');
  assert.equal(maximumActive, 1, 'Repeated IDs must still be processed serially');
});

test('processing queue rejects only the failed entry and continues draining', async () => {
  let calls = 0;
  const queue = new ProcessingQueueManager(async () => {
    calls++;
    if (calls === 1) throw new Error('expected test failure');
  });
  const request: ProcessSongRequest = {
    downloadTrackId: 'same-track',
    originalAudioPath: '/tmp/same-track.mp3',
    libraryId: 1,
    title: 'Same Track',
    artist: 'Test Artist',
  };

  const results = await Promise.allSettled([queue.enqueue(request), queue.enqueue(request)]);

  assert.equal(results[0].status, 'rejected', 'The failed entry must reject its own promise');
  assert.equal(results[1].status, 'fulfilled', 'A later entry with the same ID must still settle');
  assert.equal(calls, 2, 'The queue must continue after a processing failure');
});

test('yt-dlp download and metadata args preserve Node EJS runtime without forced player_client', () => {
  const audioArgs = buildYtDlpAudioDownloadArgs({
    audioFormat: 'mp3',
    quality: '320k',
    outputTemplate: '/tmp/audio_123.%(ext)s',
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  });

  const jsRuntimeIdx = audioArgs.indexOf('--js-runtimes');
  assert.notEqual(jsRuntimeIdx, -1, 'Audio download args must include --js-runtimes');
  assert.equal(audioArgs[jsRuntimeIdx + 1], 'node', 'Audio download args must configure node JS runtime');
  assert.equal(audioArgs.includes('--extractor-args'), false, 'Audio download args must not force --extractor-args');
  assert.equal(audioArgs.some(arg => arg.includes('player_client')), false, 'Audio download args must not hardcode player_client');
  assert.equal(audioArgs.at(-1), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');

  const trackMetaArgs = buildYtDlpMetadataArgs('https://www.youtube.com/watch?v=dQw4w9WgXcQ', false);
  const trackJsIdx = trackMetaArgs.indexOf('--js-runtimes');
  assert.notEqual(trackJsIdx, -1, 'Track metadata args must include --js-runtimes');
  assert.equal(trackMetaArgs[trackJsIdx + 1], 'node', 'Track metadata args must configure node JS runtime');
  assert.equal(trackMetaArgs.includes('--dump-json'), true);
  assert.equal(trackMetaArgs.includes('--extractor-args'), false, 'Track metadata args must not force --extractor-args');
  assert.equal(trackMetaArgs.some(arg => arg.includes('player_client')), false, 'Track metadata args must not hardcode player_client');

  const playlistMetaArgs = buildYtDlpMetadataArgs('https://www.youtube.com/playlist?list=PL123', true);
  const plJsIdx = playlistMetaArgs.indexOf('--js-runtimes');
  assert.notEqual(plJsIdx, -1, 'Playlist metadata args must include --js-runtimes');
  assert.equal(playlistMetaArgs[plJsIdx + 1], 'node', 'Playlist metadata args must configure node JS runtime');
  assert.equal(playlistMetaArgs.includes('--ignore-errors'), true);
  assert.equal(playlistMetaArgs.includes('--dump-json'), true);
  assert.equal(playlistMetaArgs.includes('--extractor-args'), false, 'Playlist metadata args must not force --extractor-args');
  assert.equal(playlistMetaArgs.some(arg => arg.includes('player_client')), false, 'Playlist metadata args must not hardcode player_client');
});
