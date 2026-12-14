import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import express from 'express';
import http from 'node:http';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';

const testDataDir = path.resolve(process.cwd(), 'data/test_lyrics_fix_verification');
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

const { buildApiSearchQueries } = await import('../lyrics/types.js');
const { fetchNeteaseLyrics } = await import('../lyrics/netease.js');
const { fetchQQMusicLyrics, resetQQSessionCacheForTests } = await import('../lyrics/qqmusic.js');
const { fetchKugouLyrics } = await import('../lyrics/kugou.js');
const { fetchLrclibLyrics } = await import('../lyrics/lrclibAdapter.js');
const { fetchLrclibDetailed, isLrcContentValid } = await import('../lib/lyrics.js');
const { fetchSongDualLyrics, fetchUnifiedElrc, fetchUnifiedLrc } = await import('../lyrics/manager.js');
const { getMusixmatchToken, clearPersistedToken, getMusixmatchTokenCachePath } = await import('../musixmatch.js');
const { computeWordIntervals, calculateWordProgress } = await import('../../src/utils/lyricsProgress.js');

const SAMPLE_SYNCED_LRC = `[00:10.00]Closing time, open all the doors
[00:15.50]And let you out into the world
[00:21.00]Closing time, turn all of the lights on
[00:26.50]Over every boy and every girl`;

const SAMPLE_YRC = `[10000,4000](10000,600,0)Clo(10600,600,0)sing (11200,800,0)time (12000,1000,0)o(13000,500,0)pen (13500,500,0)doors
[15000,4000](15000,700,0)And (15700,700,0)let (16400,700,0)you (17100,900,0)out (18000,1000,0)world
[20000,4000](20000,800,0)Turn (20800,800,0)all (21600,800,0)of (22400,800,0)the (23200,800,0)lights
[25000,4000](25000,800,0)O(25800,800,0)ver (26600,800,0)ev(27400,800,0)ery (28200,800,0)boy`;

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

// Re-implements LDDC's QRC 3DES encryptor (matching qrcDecrypt in server/lyrics/qqmusic.ts) for deterministic unit tests
const QRC_SBOX = [
  [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8, 4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13],
  [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 15, 12, 0, 1, 10, 6, 9, 11, 5, 0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
  [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1, 13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
  [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9, 10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10, 10, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
  [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6, 4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
  [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8, 9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
  [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6, 1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
  [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2, 7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11],
];
const QRC_BITNUM = (a: Buffer, b: number, c: number) =>
  (((a[Math.floor(b / 32) * 4 + 3 - Math.floor((b % 32) / 8)] >> (7 - (b % 8))) & 1) << c) >>> 0;
const QRC_INTR = (a: number, b: number, c: number) => (((a >>> (31 - b)) & 1) << c) >>> 0;
const QRC_INTL = (a: number, b: number, c: number) => ((((a << b) >>> 0) & 0x80000000) >>> c) >>> 0;
const QRC_SBIT = (a: number) => ((a & 32) | ((a & 31) >> 1) | ((a & 1) << 4)) >>> 0;
const QRC_IP = (input: Buffer): [number, number] => {
  const s0 =
    QRC_BITNUM(input, 57, 31) | QRC_BITNUM(input, 49, 30) | QRC_BITNUM(input, 41, 29) | QRC_BITNUM(input, 33, 28) |
    QRC_BITNUM(input, 25, 27) | QRC_BITNUM(input, 17, 26) | QRC_BITNUM(input, 9, 25) | QRC_BITNUM(input, 1, 24) |
    QRC_BITNUM(input, 59, 23) | QRC_BITNUM(input, 51, 22) | QRC_BITNUM(input, 43, 21) | QRC_BITNUM(input, 35, 20) |
    QRC_BITNUM(input, 27, 19) | QRC_BITNUM(input, 19, 18) | QRC_BITNUM(input, 11, 17) | QRC_BITNUM(input, 3, 16) |
    QRC_BITNUM(input, 61, 15) | QRC_BITNUM(input, 53, 14) | QRC_BITNUM(input, 45, 13) | QRC_BITNUM(input, 37, 12) |
    QRC_BITNUM(input, 29, 11) | QRC_BITNUM(input, 21, 10) | QRC_BITNUM(input, 13, 9) | QRC_BITNUM(input, 5, 8) |
    QRC_BITNUM(input, 63, 7) | QRC_BITNUM(input, 55, 6) | QRC_BITNUM(input, 47, 5) | QRC_BITNUM(input, 39, 4) |
    QRC_BITNUM(input, 31, 3) | QRC_BITNUM(input, 23, 2) | QRC_BITNUM(input, 15, 1) | QRC_BITNUM(input, 7, 0);
  const s1 =
    QRC_BITNUM(input, 56, 31) | QRC_BITNUM(input, 48, 30) | QRC_BITNUM(input, 40, 29) | QRC_BITNUM(input, 32, 28) |
    QRC_BITNUM(input, 24, 27) | QRC_BITNUM(input, 16, 26) | QRC_BITNUM(input, 8, 25) | QRC_BITNUM(input, 0, 24) |
    QRC_BITNUM(input, 58, 23) | QRC_BITNUM(input, 50, 22) | QRC_BITNUM(input, 42, 21) | QRC_BITNUM(input, 34, 20) |
    QRC_BITNUM(input, 26, 19) | QRC_BITNUM(input, 18, 18) | QRC_BITNUM(input, 10, 17) | QRC_BITNUM(input, 2, 16) |
    QRC_BITNUM(input, 60, 15) | QRC_BITNUM(input, 52, 14) | QRC_BITNUM(input, 44, 13) | QRC_BITNUM(input, 36, 12) |
    QRC_BITNUM(input, 28, 11) | QRC_BITNUM(input, 20, 10) | QRC_BITNUM(input, 12, 9) | QRC_BITNUM(input, 4, 8) |
    QRC_BITNUM(input, 62, 7) | QRC_BITNUM(input, 54, 6) | QRC_BITNUM(input, 46, 5) | QRC_BITNUM(input, 38, 4) |
    QRC_BITNUM(input, 30, 3) | QRC_BITNUM(input, 22, 2) | QRC_BITNUM(input, 14, 1) | QRC_BITNUM(input, 6, 0);
  return [s0 >>> 0, s1 >>> 0];
};
const QRC_INV_IP = (s0: number, s1: number): Buffer => {
  const data = Buffer.alloc(8);
  data[3] = (QRC_INTR(s1, 7, 7) | QRC_INTR(s0, 7, 6) | QRC_INTR(s1, 15, 5) | QRC_INTR(s0, 15, 4) | QRC_INTR(s1, 23, 3) | QRC_INTR(s0, 23, 2) | QRC_INTR(s1, 31, 1) | QRC_INTR(s0, 31, 0)) >>> 0;
  data[2] = (QRC_INTR(s1, 6, 7) | QRC_INTR(s0, 6, 6) | QRC_INTR(s1, 14, 5) | QRC_INTR(s0, 14, 4) | QRC_INTR(s1, 22, 3) | QRC_INTR(s0, 22, 2) | QRC_INTR(s1, 30, 1) | QRC_INTR(s0, 30, 0)) >>> 0;
  data[1] = (QRC_INTR(s1, 5, 7) | QRC_INTR(s0, 5, 6) | QRC_INTR(s1, 13, 5) | QRC_INTR(s0, 13, 4) | QRC_INTR(s1, 21, 3) | QRC_INTR(s0, 21, 2) | QRC_INTR(s1, 29, 1) | QRC_INTR(s0, 29, 0)) >>> 0;
  data[0] = (QRC_INTR(s1, 4, 7) | QRC_INTR(s0, 4, 6) | QRC_INTR(s1, 12, 5) | QRC_INTR(s0, 12, 4) | QRC_INTR(s1, 20, 3) | QRC_INTR(s0, 20, 2) | QRC_INTR(s1, 28, 1) | QRC_INTR(s0, 28, 0)) >>> 0;
  data[7] = (QRC_INTR(s1, 3, 7) | QRC_INTR(s0, 3, 6) | QRC_INTR(s1, 11, 5) | QRC_INTR(s0, 11, 4) | QRC_INTR(s1, 19, 3) | QRC_INTR(s0, 19, 2) | QRC_INTR(s1, 27, 1) | QRC_INTR(s0, 27, 0)) >>> 0;
  data[6] = (QRC_INTR(s1, 2, 7) | QRC_INTR(s0, 2, 6) | QRC_INTR(s1, 10, 5) | QRC_INTR(s0, 10, 4) | QRC_INTR(s1, 18, 3) | QRC_INTR(s0, 18, 2) | QRC_INTR(s1, 26, 1) | QRC_INTR(s0, 26, 0)) >>> 0;
  data[5] = (QRC_INTR(s1, 1, 7) | QRC_INTR(s0, 1, 6) | QRC_INTR(s1, 9, 5) | QRC_INTR(s0, 9, 4) | QRC_INTR(s1, 17, 3) | QRC_INTR(s0, 17, 2) | QRC_INTR(s1, 25, 1) | QRC_INTR(s0, 25, 0)) >>> 0;
  data[4] = (QRC_INTR(s1, 0, 7) | QRC_INTR(s0, 0, 6) | QRC_INTR(s1, 8, 5) | QRC_INTR(s0, 8, 4) | QRC_INTR(s1, 16, 3) | QRC_INTR(s0, 16, 2) | QRC_INTR(s1, 24, 1) | QRC_INTR(s0, 24, 0)) >>> 0;
  return data;
};
const QRC_F = (state: number, key: number[]) => {
  const t1 = (QRC_INTL(state, 31, 0) | (((state & 0xf0000000) >>> 1) >>> 0) | QRC_INTL(state, 4, 5) | QRC_INTL(state, 3, 6) | (((state & 0x0f000000) >>> 3) >>> 0) | QRC_INTL(state, 8, 11) | QRC_INTL(state, 7, 12) | (((state & 0x00f00000) >>> 5) >>> 0) | QRC_INTL(state, 12, 17) | QRC_INTL(state, 11, 18) | (((state & 0x000f0000) >>> 7) >>> 0) | QRC_INTL(state, 16, 23)) >>> 0;
  const t2 = (QRC_INTL(state, 15, 0) | (((state & 0x0000f000) << 15) >>> 0) | QRC_INTL(state, 20, 5) | QRC_INTL(state, 19, 6) | (((state & 0x00000f00) << 13) >>> 0) | QRC_INTL(state, 24, 11) | QRC_INTL(state, 23, 12) | (((state & 0x000000f0) << 11) >>> 0) | QRC_INTL(state, 28, 17) | QRC_INTL(state, 27, 18) | (((state & 0x0000000f) << 9) >>> 0) | QRC_INTL(state, 0, 23)) >>> 0;
  const lrg = [(t1 >>> 24) & 0xff, (t1 >>> 16) & 0xff, (t1 >>> 8) & 0xff, (t2 >>> 24) & 0xff, (t2 >>> 16) & 0xff, (t2 >>> 8) & 0xff];
  for (let i = 0; i < 6; i++) lrg[i] ^= key[i];
  const st = (((QRC_SBOX[0][QRC_SBIT(lrg[0] >> 2)] << 28) >>> 0) | ((QRC_SBOX[1][QRC_SBIT(((lrg[0] & 0x03) << 4) | (lrg[1] >> 4))] << 24) >>> 0) | ((QRC_SBOX[2][QRC_SBIT(((lrg[1] & 0x0f) << 2) | (lrg[2] >> 6))] << 20) >>> 0) | ((QRC_SBOX[3][QRC_SBIT(lrg[2] & 0x3f)] << 16) >>> 0) | ((QRC_SBOX[4][QRC_SBIT(lrg[3] >> 2)] << 12) >>> 0) | ((QRC_SBOX[5][QRC_SBIT(((lrg[3] & 0x03) << 4) | (lrg[4] >> 4))] << 8) >>> 0) | ((QRC_SBOX[6][QRC_SBIT(((lrg[4] & 0x0f) << 2) | (lrg[5] >> 6))] << 4) >>> 0) | QRC_SBOX[7][QRC_SBIT(lrg[5] & 0x3f)]) >>> 0;
  return (QRC_INTL(st, 15, 0) | QRC_INTL(st, 6, 1) | QRC_INTL(st, 19, 2) | QRC_INTL(st, 20, 3) | QRC_INTL(st, 28, 4) | QRC_INTL(st, 11, 5) | QRC_INTL(st, 27, 6) | QRC_INTL(st, 16, 7) | QRC_INTL(st, 0, 8) | QRC_INTL(st, 14, 9) | QRC_INTL(st, 22, 10) | QRC_INTL(st, 25, 11) | QRC_INTL(st, 4, 12) | QRC_INTL(st, 17, 13) | QRC_INTL(st, 30, 14) | QRC_INTL(st, 9, 15) | QRC_INTL(st, 1, 16) | QRC_INTL(st, 7, 17) | QRC_INTL(st, 23, 18) | QRC_INTL(st, 13, 19) | QRC_INTL(st, 31, 20) | QRC_INTL(st, 26, 21) | QRC_INTL(st, 2, 22) | QRC_INTL(st, 8, 23) | QRC_INTL(st, 18, 24) | QRC_INTL(st, 12, 25) | QRC_INTL(st, 29, 26) | QRC_INTL(st, 5, 27) | QRC_INTL(st, 21, 28) | QRC_INTL(st, 10, 29) | QRC_INTL(st, 3, 30) | QRC_INTL(st, 24, 31)) >>> 0;
};
const QRC_KS = (key: Buffer, mode: number) => {
  const shifts = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
  const pc = [56, 48, 40, 32, 24, 16, 8, 0, 57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35];
  const pd = [62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 60, 52, 44, 36, 28, 20, 12, 4, 27, 19, 11, 3];
  const comp = [13, 16, 10, 23, 0, 4, 2, 27, 14, 5, 20, 9, 22, 18, 11, 3, 25, 7, 15, 6, 26, 19, 12, 1, 40, 51, 30, 36, 46, 54, 29, 39, 50, 44, 32, 47, 43, 48, 38, 55, 33, 52, 45, 41, 49, 35, 28, 31];
  const schedule: number[][] = Array.from({ length: 16 }, () => new Array(6).fill(0));
  let c = 0; let d = 0;
  for (let i = 0; i < 28; i++) c = (c + QRC_BITNUM(key, pc[i], 31 - i)) >>> 0;
  for (let i = 0; i < 28; i++) d = (d + QRC_BITNUM(key, pd[i], 31 - i)) >>> 0;
  for (let i = 0; i < 16; i++) {
    const sh = shifts[i];
    c = (((c << sh) | (c >>> (28 - sh))) & 0xfffffff0) >>> 0;
    d = (((d << sh) | (d >>> (28 - sh))) & 0xfffffff0) >>> 0;
    const togen = mode === 0 ? 15 - i : i;
    for (let j = 0; j < 24; j++) schedule[togen][Math.floor(j / 8)] |= QRC_INTR(c, comp[j], 7 - (j % 8));
    for (let j = 24; j < 48; j++) schedule[togen][Math.floor(j / 8)] |= QRC_INTR(d, comp[j] - 27, 7 - (j % 8));
  }
  return schedule;
};
function encodeQrcHex(qrcXmlText: string): string {
  const compressed = zlib.deflateSync(Buffer.from(qrcXmlText, 'utf8'));
  const padLen = (8 - (compressed.length % 8)) % 8;
  const padded = padLen > 0 ? Buffer.concat([compressed, Buffer.alloc(padLen, 0)]) : compressed;
  const QRC_KEY = Buffer.from('!@#)(*$%123ZXC!@!@#)(NHL', 'utf8');
  const schedule = [QRC_KS(QRC_KEY.subarray(0, 8), 1), QRC_KS(QRC_KEY.subarray(8, 16), 0), QRC_KS(QRC_KEY.subarray(16, 24), 1)];
  const out: Buffer[] = [];
  for (let i = 0; i < padded.length; i += 8) {
    let cur = Buffer.from(padded.subarray(i, i + 8));
    for (let r = 0; r < 3; r++) {
      let [s0, s1] = QRC_IP(cur);
      for (let idx = 0; idx < 15; idx++) {
        const prev = s1;
        s1 = (QRC_F(s1, schedule[r][idx]) ^ s0) >>> 0;
        s0 = prev;
      }
      s0 = (QRC_F(s1, schedule[r][15]) ^ s0) >>> 0;
      cur = QRC_INV_IP(s0, s1);
    }
    out.push(cur);
  }
  return Buffer.concat(out).toString('hex');
}

function decryptNeteaseSearchKeyword(body: string): string {
  const paramsHex = body.replace(/^params=/, '');
  const decipher = crypto.createDecipheriv('aes-128-ecb', Buffer.from('e82ckenh8dichen8', 'utf8'), null);
  decipher.setAutoPadding(true);
  const plain = Buffer.concat([
    decipher.update(Buffer.from(paramsHex, 'hex')),
    decipher.final(),
  ]).toString('utf8');
  const parts = plain.split('-36cd479b6b5-');
  const parsed = JSON.parse(parts[1]);
  return String(parsed.keyword || '');
}

function jsonResponse(data: any, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('Lyrics Retrieval Audit & Fix Verification Suite', async (t) => {
  const originalFetch = globalThis.fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
    resetQQSessionCacheForTests();
    if (fs.existsSync(testDataDir)) {
      fs.rmSync(testDataDir, { recursive: true, force: true });
    }
  });

  await t.test('Case 0: buildApiSearchQueries produces clean, case-insensitively deduplicated variants', () => {
    const queries = buildApiSearchQueries('Closing Time (2012 Remastered)', 'Semisonic');
    assert.deepStrictEqual(queries, [
      'Semisonic Closing Time',
      'Closing Time Semisonic',
      'Semisonic Closing Time (2012 Remastered)',
      'Closing Time',
    ]);

    const multi = buildApiSearchQueries('No BS (feat. Kevin McCall)', 'Chris Brown;Kevin McCall');
    assert.ok(multi.includes('Chris Brown Kevin McCall No BS'));
    assert.ok(multi.includes('Chris Brown No BS'));
    assert.ok(multi.includes('No BS Chris Brown'));
    assert.strictEqual(new Set(multi.map(q => q.toLowerCase())).size, multi.length);
  });

  await t.test('Case 1 & 2: Semisonic - Closing Time exact LRCLIB LRC match', async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://lrclib.net/api/get')) {
        return jsonResponse({
          id: 296096,
          trackName: 'Closing Time',
          artistName: 'Semisonic',
          albumName: 'Feeling Strangely Fine',
          duration: 274,
          instrumental: false,
          plainLyrics: 'Closing time, open all the doors',
          syncedLyrics: SAMPLE_SYNCED_LRC,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const res = await fetchLrclibLyrics('Closing Time', 'Semisonic', {
      album: 'Feeling Strangely Fine',
      duration: 274,
    });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.source, 'lrclib');
    assert.strictEqual(res.format, 'LRC');
    assert.strictEqual(res.trackTitle, 'Closing Time');
    assert.strictEqual(res.trackArtist, 'Semisonic');
    assert.strictEqual(res.elrc, undefined);
    assert.ok(res.lrc?.includes('[00:10.00]Closing time'));
  });

  await t.test('Case 3: LRCLIB ranks studio match over live/remix/plain-only and rejects genuine ambiguity', async () => {
    // Part A: Multiple recordings -> rejects live/remix/plain-only/wrong artist and picks clean studio match
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://lrclib.net/api/get')) {
        return jsonResponse({ message: 'Not found' }, 404);
      }
      if (url.startsWith('https://lrclib.net/api/search')) {
        return jsonResponse([
          {
            id: 1,
            trackName: 'Closing Time (Live Acoustic)',
            artistName: 'Semisonic',
            duration: 274,
            instrumental: false,
            syncedLyrics: SAMPLE_SYNCED_LRC,
          },
          {
            id: 2,
            trackName: 'Closing Time',
            artistName: 'Semisonic',
            duration: 274,
            instrumental: false,
            plainLyrics: 'Closing time plain only',
            syncedLyrics: null,
          },
          {
            id: 3,
            trackName: 'Closing Time [Greatest Hits, 2005]',
            artistName: 'Semisonic/Semisonic',
            albumName: 'Greatest Hits',
            duration: 276,
            instrumental: false,
            syncedLyrics: SAMPLE_SYNCED_LRC,
          },
          {
            id: 4,
            trackName: 'Closing Time',
            artistName: 'Semisonic',
            albumName: 'Feeling Strangely Fine',
            duration: 274,
            instrumental: false,
            syncedLyrics: SAMPLE_SYNCED_LRC,
          },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const studioWin = await fetchLrclibDetailed(
      { title: 'Closing Time', artist: 'Semisonic', duration: 274 },
      { requireSynced: true }
    );
    assert.strictEqual(studioWin.id, 4);
    assert.strictEqual(studioWin.trackName, 'Closing Time');
    assert.ok(studioWin.rejections.some(r => r.includes('Unrequested version qualifier "live"')));
    assert.ok(studioWin.rejections.some(r => r.includes('Plain lyrics only')));

    // Part B: Ambiguous tied candidates with conflicting durations (>15s apart) and NO duration hint
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://lrclib.net/api/get')) {
        return jsonResponse({ message: 'Not found' }, 404);
      }
      if (url.startsWith('https://lrclib.net/api/search')) {
        return jsonResponse([
          {
            id: 101,
            trackName: 'Closing Time',
            artistName: 'Semisonic',
            duration: 180,
            instrumental: false,
            syncedLyrics: SAMPLE_SYNCED_LRC,
          },
          {
            id: 102,
            trackName: 'Closing Time',
            artistName: 'Semisonic',
            duration: 274,
            instrumental: false,
            syncedLyrics: SAMPLE_SYNCED_LRC,
          },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const ambiguous = await fetchLrclibDetailed(
      { title: 'Closing Time', artist: 'Semisonic' },
      { requireSynced: true }
    );
    assert.strictEqual(ambiguous.synced, null);
    assert.ok(ambiguous.error?.includes('Ambiguous LRCLIB candidates'));
  });

  await t.test('Case 4: LRCLIB duration mismatch rejects relaxed /get and /search candidates', async () => {
    const logs: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://lrclib.net/api/get') && url.includes('duration=')) {
        return jsonResponse({ message: 'Not found' }, 404);
      }
      if (url.startsWith('https://lrclib.net/api/get')) {
        // Relaxed /get returns the 274s track when caller wanted 120s!
        return jsonResponse({
          id: 296096,
          trackName: 'Closing Time',
          artistName: 'Semisonic',
          duration: 274,
          instrumental: false,
          syncedLyrics: SAMPLE_SYNCED_LRC,
        });
      }
      if (url.startsWith('https://lrclib.net/api/search')) {
        return jsonResponse([
          {
            id: 296096,
            trackName: 'Closing Time',
            artistName: 'Semisonic',
            duration: 274,
            instrumental: false,
            syncedLyrics: SAMPLE_SYNCED_LRC,
          },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const res = await fetchLrclibLyrics('Closing Time', 'Semisonic', {
      duration: 120,
      onLog: (m) => logs.push(m),
    });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.lrc, undefined);
    assert.ok(logs.some(m => m.includes('Duration difference (154.0s) exceeds tolerance')));
  });

  await t.test('Case 5: Song with LRCLIB LRC only keeps LRC and eLRC strictly separate', async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://lrclib.net/api/get')) {
        return jsonResponse({
          id: 296096,
          trackName: 'Closing Time',
          artistName: 'Semisonic',
          duration: 274,
          instrumental: false,
          syncedLyrics: SAMPLE_SYNCED_LRC,
        });
      }
      return jsonResponse({ code: 200, data: { resources: [] }, request: { data: { body: { item_song: [] } } } });
    }) as typeof fetch;

    const elrcOnly = await fetchUnifiedElrc('Closing Time', 'Semisonic', undefined, 274, {
      providers: ['lrclib'],
    });
    assert.strictEqual(elrcOnly.success, false);
    assert.strictEqual(elrcOnly.elrc, undefined);

    const dual = await fetchSongDualLyrics('Closing Time', 'Semisonic', undefined, 274, {
      providers: ['lrclib'],
    });
    assert.strictEqual(dual.elrcResult, undefined);
    assert.ok(dual.lrcResult?.lrc);
    assert.strictEqual(dual.lrcResult?.source, 'lrclib');
    assert.strictEqual(dual.lrcResult?.format, 'LRC');
  });

  await t.test('Case 6: LRCLIB in provider list never blocks genuine eLRC from another provider', async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://lrclib.net/api/get')) {
        return jsonResponse({
          id: 296096,
          trackName: 'Closing Time',
          artistName: 'Semisonic',
          duration: 274,
          instrumental: false,
          syncedLyrics: SAMPLE_SYNCED_LRC,
        });
      }
      if (url.includes('interface.music.163.com/eapi/search/song/list/page')) {
        return jsonResponse({
          code: 200,
          data: {
            resources: [
              {
                baseInfo: {
                  simpleSongData: {
                    id: 777001,
                    name: 'Closing Time',
                    ar: [{ name: 'Semisonic' }],
                    dt: 274000,
                  },
                },
              },
            ],
          },
        });
      }
      if (url.includes('interface.music.163.com/eapi/song/lyric/v1')) {
        return jsonResponse({
          code: 200,
          yrc: { lyric: SAMPLE_YRC },
          lrc: { lyric: SAMPLE_SYNCED_LRC },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    // Even if 'lrclib' is listed BEFORE 'netease', fetchUnifiedElrc must skip lrclib and get NetEase YRC
    const unifiedElrc = await fetchUnifiedElrc('Closing Time', 'Semisonic', undefined, 274, {
      providers: ['lrclib', 'netease'],
    });
    assert.strictEqual(unifiedElrc.success, true);
    assert.strictEqual(unifiedElrc.source, 'netease');
    assert.strictEqual(unifiedElrc.format, 'YRC');
    assert.ok(unifiedElrc.elrc?.includes('<'));

    // fetchSongDualLyrics with ['lrclib', 'netease']: lrclib satisfies LRC, continues for eLRC -> NetEase satisfies eLRC
    const dual = await fetchSongDualLyrics('Closing Time', 'Semisonic', undefined, 274, {
      providers: ['lrclib', 'netease'],
    });
    assert.strictEqual(dual.lrcResult?.source, 'lrclib');
    assert.strictEqual(dual.elrcResult?.source, 'netease');
    assert.ok(dual.elrcResult?.elrc.includes('<'));
  });

  await t.test('Case 7: Multi-query search continues after irrelevant query 1 results across NetEase, QQ Music, Kugou', async () => {
    // 7A. NetEase: query 1 returns wrong artist, query 2 returns match
    const neteaseKeywords: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('interface.music.163.com/eapi/search/song/list/page')) {
        const kw = decryptNeteaseSearchKeyword(String(init?.body || ''));
        neteaseKeywords.push(kw);
        if (neteaseKeywords.length === 1) {
          return jsonResponse({
            code: 200,
            data: {
              resources: [
                {
                  baseInfo: {
                    simpleSongData: {
                      id: 9991,
                      name: 'Completely Different Song',
                      ar: [{ name: 'Someone Else' }],
                      dt: 200000,
                    },
                  },
                },
              ],
            },
          });
        }
        return jsonResponse({
          code: 200,
          data: {
            resources: [
              {
                baseInfo: {
                  simpleSongData: {
                    id: 9992,
                    name: 'Closing Time',
                    ar: [{ name: 'Semisonic' }],
                    dt: 274000,
                  },
                },
              },
            ],
          },
        });
      }
      if (url.includes('interface.music.163.com/eapi/song/lyric/v1')) {
        return jsonResponse({
          code: 200,
          yrc: { lyric: SAMPLE_YRC },
          lrc: { lyric: SAMPLE_SYNCED_LRC },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const neteaseRes = await fetchNeteaseLyrics('Closing Time', 'Semisonic', { duration: 274 });
    assert.strictEqual(neteaseRes.success, true);
    assert.ok(neteaseKeywords.length >= 2, 'NetEase must continue past irrelevant query 1');

    // 7B. QQ Music: query 1 returns irrelevant track, query 2 returns valid QRC track
    resetQQSessionCacheForTests();
    const qqQueries: string[] = [];
    const encryptedQrcHex = encodeQrcHex(`<Lyric_1 LyricType="1" LyricContent="[10000,4000]Clo(10000,500)sing (10500,500)time (11000,1000)open (12000,1000)all (13000,1000)doors\n[15000,4000]And (15000,500)let (15500,500)you (16000,1000)out (17000,1000)in (18000,1000)world\n[20000,4000]Turn (20000,500)all (20500,500)of (21000,1000)the (22000,1000)lights\n[25000,4000]Over (25000,500)every (25500,500)boy (26000,1000)and (27000,1000)girl"/>`);

    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}'));
      const method = body?.request?.method;
      if (method === 'GetSession') {
        return jsonResponse({ request: { data: { session: { uid: '1', sid: '2', userip: '127.0.0.1' } } } });
      }
      if (method === 'DoSearchForQQMusicLite') {
        const q = String(body.request.param.query || '');
        qqQueries.push(q);
        if (qqQueries.length === 1) {
          return jsonResponse({
            request: {
              data: {
                body: {
                  item_song: [{ id: 1, mid: 'bad1', title: 'Wrong Track', singer: [{ name: 'Wrong Artist' }], interval: 180 }],
                },
              },
            },
          });
        }
        return jsonResponse({
          request: {
            data: {
              body: {
                item_song: [{ id: 2, mid: 'good1', title: 'Closing Time', singer: [{ name: 'Semisonic' }], interval: 274 }],
              },
            },
          },
        });
      }
      if (method === 'GetPlayLyricInfo') {
        return jsonResponse({ request: { data: { lyric: encryptedQrcHex } } });
      }
      throw new Error(`Unexpected QQ method: ${method}`);
    }) as typeof fetch;

    const qqRes = await fetchQQMusicLyrics('Closing Time', 'Semisonic', { duration: 274 });
    assert.strictEqual(qqRes.success, true);
    assert.strictEqual(qqRes.format, 'QRC');
    assert.ok(qqQueries.length >= 2, 'QQ Music must continue past irrelevant query 1');

    // 7C. Kugou: mobilecdn query 1 returns irrelevant track -> triggers complexsearch / query 2 and finds KRC
    const krcB64 = encodeKrcBase64(SAMPLE_KRC);
    let complexCalls = 0;
    const kugouMobileKeywords: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://mobilecdn.kugou.com/')) {
        const kw = new URL(url).searchParams.get('keyword') || '';
        kugouMobileKeywords.push(kw);
        return jsonResponse({
          data: {
            info: [{ hash: 'BADHASH', songname: 'Other Song', singername: 'Other', duration: 200 }],
          },
        });
      }
      if (url.startsWith('https://complexsearch.kugou.com/')) {
        complexCalls++;
        if (complexCalls === 1) {
          // Even complexsearch on query 1 returns irrelevant results; Kugou must continue to query 2!
          return jsonResponse({
            data: {
              lists: [{ FileHash: 'BADHASH2', SongName: 'Unrelated Track', SingerName: 'Someone Else', Duration: 200 }],
            },
          });
        }
        return jsonResponse({
          data: {
            lists: [{ FileHash: 'GOODHASH', SongName: 'Closing Time', SingerName: 'Semisonic', Duration: 274 }],
          },
        });
      }
      if (url.startsWith('https://lyrics.kugou.com/v1/search')) {
        return jsonResponse({ candidates: [{ id: '123', accesskey: 'abc' }] });
      }
      if (url.startsWith('https://lyrics.kugou.com/download')) {
        return jsonResponse({ content: krcB64 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const kugouRes = await fetchKugouLyrics('Closing Time', 'Semisonic', { duration: 274 });
    assert.strictEqual(kugouRes.success, true);
    assert.strictEqual(kugouRes.format, 'KRC');
    assert.ok(complexCalls >= 2, 'Kugou must fall back to complexsearch and continue across query variants');
    assert.ok(kugouMobileKeywords.length >= 2, 'Kugou must iterate multiple query variants');
  });

  await t.test('Case 8: Provider timeout/HTTP failure on query 1 or provider 1 continues cleanly to next query/provider', async () => {
    let callCount = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('interface.music.163.com/eapi/search/song/list/page')) {
        callCount++;
        if (callCount === 1) {
          return jsonResponse({ error: 'rate limit' }, 503);
        }
        return jsonResponse({
          code: 200,
          data: {
            resources: [
              {
                baseInfo: {
                  simpleSongData: {
                    id: 5551,
                    name: 'Closing Time',
                    ar: [{ name: 'Semisonic' }],
                    dt: 274000,
                  },
                },
              },
            ],
          },
        });
      }
      if (url.includes('interface.music.163.com/eapi/song/lyric/v1')) {
        return jsonResponse({
          code: 200,
          yrc: { lyric: SAMPLE_YRC },
          lrc: { lyric: SAMPLE_SYNCED_LRC },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const neteaseRes = await fetchNeteaseLyrics('Closing Time', 'Semisonic', { duration: 274 });
    assert.strictEqual(neteaseRes.success, true);
    assert.strictEqual(callCount, 2);

    // Whole provider timeout on QQ Music falls through cleanly to LRCLIB in dual search
    resetQQSessionCacheForTests();
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('u.y.qq.com')) {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }
      if (url.startsWith('https://lrclib.net/api/get')) {
        return jsonResponse({
          id: 296096,
          trackName: 'Closing Time',
          artistName: 'Semisonic',
          duration: 274,
          instrumental: false,
          syncedLyrics: SAMPLE_SYNCED_LRC,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const dual = await fetchSongDualLyrics('Closing Time', 'Semisonic', undefined, 274, {
      providers: ['qqmusic', 'lrclib'],
    });
    assert.strictEqual(dual.elrcResult, undefined);
    assert.strictEqual(dual.lrcResult?.source, 'lrclib');
    assert.ok(dual.lrcResult?.lrc);
  });

  await t.test('Case 9 & 10: Existing valid .lrc/.elrc.lrc are preserved; missing formats refetch cleanly and reload via API', async () => {
    const hashedPassword = await bcrypt.hash('password123', 10);
    const now = new Date();
    const [user] = await db.insert(users).values({
      username: 'lyrics_refetch_tester',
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
      const libDir = path.join(testDataDir, 'music_lib');
      fs.mkdirSync(libDir, { recursive: true });
      const [lib] = await db.insert(libraries).values({
        name: 'Lyrics Test Library',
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

      // Case 10: Refetch when no lyrics exist yet -> fetches LRC from LRCLIB, writes .lrc only, returns found=true, then GET /lyrics returns new content
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(baseUrl)) {
          return originalFetch(input, init);
        }
        if (url.startsWith('https://lrclib.net/api/get')) {
          return jsonResponse({
            id: 296096,
            trackName: 'Closing Time',
            artistName: 'Semisonic',
            duration: 274,
            instrumental: false,
            syncedLyrics: SAMPLE_SYNCED_LRC,
          });
        }
        // Other providers return empty
        return jsonResponse({ code: 200, data: { resources: [], info: [], lists: [] }, request: { data: { body: { item_song: [] } } } });
      }) as typeof fetch;

      const refetch1 = await originalFetch(`${baseUrl}/api/songs/${songRow.id}/lyrics/refetch`, {
        method: 'POST',
        headers: { Cookie: `yimly_token=${token}` },
      });
      assert.strictEqual(refetch1.status, 200);
      const refetchData1: any = await refetch1.json();
      assert.strictEqual(refetchData1.found, true);
      assert.strictEqual(refetchData1.hasLrc, true);
      assert.strictEqual(refetchData1.savedLrc, true);
      assert.strictEqual(refetchData1.hasElrc, false);
      assert.strictEqual(fs.existsSync(elrcPath), false, 'LRCLIB LRC must never be saved as .elrc.lrc');
      assert.ok(isLrcContentValid(fs.readFileSync(lrcPath, 'utf8')));

      const lyricsFetchAfterRefetch = await originalFetch(`${baseUrl}/api/songs/${songRow.id}/lyrics`, {
        headers: { Cookie: `yimly_token=${token}` },
      });
      assert.strictEqual(lyricsFetchAfterRefetch.status, 200);
      const servedLrc = await lyricsFetchAfterRefetch.text();
      assert.ok(servedLrc.includes('[00:10.00]Closing time'));

      // Case 9: Write custom valid .lrc AND .elrc.lrc, then run refetch when providers fail or return different lyrics -> existing valid files MUST NOT be overwritten
      const customLrc = '[00:05.00]User custom line-synced lyrics\n[00:10.00]Preserved safely';
      const customElrc = '[00:04.50] <00:05.00>User <00:05.50>custom <00:06.00>word-synced';
      fs.writeFileSync(lrcPath, customLrc, 'utf8');
      fs.writeFileSync(elrcPath, customElrc, 'utf8');
      await db.update(lyrics).set({ lrcPath, elrcPath }).where(eq(lyrics.songId, songRow.id));

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(baseUrl)) {
          return originalFetch(input, init);
        }
        return jsonResponse({ message: 'Not found', data: { resources: [] } }, 404);
      }) as typeof fetch;

      const refetch2 = await originalFetch(`${baseUrl}/api/songs/${songRow.id}/lyrics/refetch`, {
        method: 'POST',
        headers: { Cookie: `yimly_token=${token}` },
      });
      assert.strictEqual(refetch2.status, 200);
      const refetchData2: any = await refetch2.json();
      assert.strictEqual(refetchData2.savedLrc, false);
      assert.strictEqual(refetchData2.savedElrc, false);
      assert.strictEqual(fs.readFileSync(lrcPath, 'utf8'), customLrc);
      assert.strictEqual(fs.readFileSync(elrcPath, 'utf8'), customElrc);

      // Verify invalid/stale file is replaced while valid file is kept
      fs.writeFileSync(lrcPath, '   ', 'utf8');
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(baseUrl)) {
          return originalFetch(input, init);
        }
        if (url.startsWith('https://lrclib.net/api/get')) {
          return jsonResponse({
            id: 296096,
            trackName: 'Closing Time',
            artistName: 'Semisonic',
            duration: 274,
            instrumental: false,
            syncedLyrics: SAMPLE_SYNCED_LRC,
          });
        }
        return jsonResponse({ code: 200, data: { resources: [] }, request: { data: { body: { item_song: [] } } } });
      }) as typeof fetch;

      const refetch3 = await originalFetch(`${baseUrl}/api/songs/${songRow.id}/lyrics/refetch`, {
        method: 'POST',
        headers: { Cookie: `yimly_token=${token}` },
      });
      assert.strictEqual(refetch3.status, 200);
      const refetchData3: any = await refetch3.json();
      assert.strictEqual(refetchData3.savedLrc, true);
      assert.strictEqual(refetchData3.savedElrc, false);
      assert.strictEqual(fs.readFileSync(elrcPath, 'utf8'), customElrc);
      assert.ok(fs.readFileSync(lrcPath, 'utf8').includes('[00:10.00]Closing time'));
    } finally {
      server.close();
    }
  });

  await t.test('Case 11: eLRC provider search fallbacks (NetEase cloudsearch, QQ client_search_cp, Kugou mobileservice) & Musixmatch placeholder rejection', async () => {
    // 11A. NetEase EAPI returns code 405 rate limit -> falls back to cloudsearch/pc and retrieves YRC
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('interface.music.163.com/eapi/search/song/list/page')) {
        return jsonResponse({ code: 405, msg: '操作频繁，请稍候再试' });
      }
      if (url.includes('music.163.com/api/cloudsearch/pc')) {
        return jsonResponse({
          code: 200,
          result: {
            songs: [
              { id: 19157048, name: 'Closing Time', ar: [{ name: 'Semisonic' }], dt: 274000 },
            ],
          },
        });
      }
      if (url.includes('interface.music.163.com/eapi/song/lyric/v1')) {
        return jsonResponse({ code: 200, yrc: { lyric: SAMPLE_YRC }, lrc: { lyric: SAMPLE_SYNCED_LRC } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const neteaseRes = await fetchNeteaseLyrics('Closing Time', 'Semisonic', { duration: 274 });
    assert.strictEqual(neteaseRes.success, true);
    assert.strictEqual(neteaseRes.format, 'YRC');
    assert.ok(neteaseRes.elrc?.includes('<00:10.00>'));

    // 11B. QQ Music DoSearchForQQMusicLite returns empty (code 2001/oversea_switch) -> falls back to client_search_cp and decrypts QRC
    resetQQSessionCacheForTests();
    const encryptedQrcHex = encodeQrcHex(`<Lyric_1 LyricType="1" LyricContent="[10000,4000]Clo(10000,500)sing (10500,500)time (11000,1000)open (12000,1000)all (13000,1000)doors\n[15000,4000]And (15000,500)let (15500,500)you (16000,1000)out (17000,1000)in (18000,1000)world\n[20000,4000]Turn (20000,500)all (20500,500)of (21000,1000)the (22000,1000)lights\n[25000,4000]Over (25000,500)every (25500,500)boy (26000,1000)and (27000,1000)girl"/>`);

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('c.y.qq.com/soso/fcgi-bin/client_search_cp')) {
        return jsonResponse({
          code: 0,
          data: {
            song: {
              list: [
                { songid: 97773, songmid: '000MFBrJ0WUpXD', songname: 'Closing Time', singer: [{ name: 'Semisonic' }], interval: 274 },
              ],
            },
          },
        });
      }
      const body = JSON.parse(String(init?.body || '{}'));
      const method = body?.request?.method;
      if (method === 'GetSession') {
        return jsonResponse({ request: { data: { session: { uid: '0', sid: '0', userip: '' } } } });
      }
      if (method === 'DoSearchForQQMusicLite') {
        return jsonResponse({ request: { code: 2001, data: { body: { item_song: [] } } } });
      }
      if (method === 'GetPlayLyricInfo') {
        return jsonResponse({ request: { data: { lyric: encryptedQrcHex } } });
      }
      throw new Error(`Unexpected URL/method: ${url} / ${method}`);
    }) as typeof fetch;

    const qqRes = await fetchQQMusicLyrics('Closing Time', 'Semisonic', { duration: 274 });
    assert.strictEqual(qqRes.success, true);
    assert.strictEqual(qqRes.format, 'QRC');
    assert.ok(qqRes.elrc?.includes('<00:10.00>'));

    // 11C. Kugou mobilecdn throws TLS SAN error -> falls back to HTTPS mobileservice.kugou.com and decrypts KRC
    const krcB64 = encodeKrcBase64(SAMPLE_KRC);
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://mobilecdn.kugou.com/')) {
        throw new Error('ERR_TLS_CERT_ALTNAME_INVALID');
      }
      if (url.startsWith('https://mobileservice.kugou.com/')) {
        return jsonResponse({
          status: 1,
          data: {
            info: [
              { hash: '185ab5a2e561f7de7ebb90eeff17c80c', songname: 'Closing Time', singername: 'semisonic', duration: 273 },
            ],
          },
        });
      }
      if (url.startsWith('https://lyrics.kugou.com/v1/search')) {
        return jsonResponse({ candidates: [{ id: '123', accesskey: 'abc' }] });
      }
      if (url.startsWith('https://lyrics.kugou.com/download')) {
        return jsonResponse({ content: krcB64 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const kugouRes = await fetchKugouLyrics('Closing Time', 'Semisonic', { duration: 274 });
    assert.strictEqual(kugouRes.success, true);
    assert.strictEqual(kugouRes.format, 'KRC');
    assert.ok(kugouRes.elrc?.includes('<00:10.00>'));

    // 11D. Musixmatch must reject and purge all-zero placeholder tokens (never cache 0000... to disk)
    clearPersistedToken();
    const tokenCachePath = getMusixmatchTokenCachePath();
    fs.mkdirSync(path.dirname(tokenCachePath), { recursive: true });
    fs.writeFileSync(tokenCachePath, JSON.stringify({
      token: '00000000000000000000000000000000000000000000000000000000',
      expiresAt: Date.now() + 3600000,
    }));

    globalThis.fetch = (async () => jsonResponse({
      message: {
        header: { status_code: 200 },
        body: { user_token: '00000000000000000000000000000000000000000000000000000000' },
      },
    })) as typeof fetch;

    await assert.rejects(
      () => getMusixmatchToken(false),
      /placeholder token/i
    );
    assert.strictEqual(fs.existsSync(tokenCachePath), false, 'Poisoned all-zero token cache must be deleted');
  });

  await t.test('Case 12: Coexistence of .lrc & .elrc.lrc via API + word-level karaoke highlighting progress', async () => {
    const libDir = path.join(testDataDir, 'elrc_coexist_lib');
    fs.mkdirSync(libDir, { recursive: true });
    const [lib] = await db.insert(libraries).values({
      name: 'eLRC Coexistence Library',
      path: libDir,
      lastScan: new Date(),
    }).returning();
    const [artistRow] = await db.insert(artists).values({ name: 'The Weeknd' }).returning();
    const audioPath = path.join(libDir, 'Blinding Lights.mp3');
    const lrcPath = path.join(libDir, 'Blinding Lights.lrc');
    const elrcPath = path.join(libDir, 'Blinding Lights.elrc.lrc');
    fs.writeFileSync(audioPath, 'dummy-mp3-bytes');

    const [songRow] = await db.insert(songs).values({
      libraryId: lib.id,
      artistId: artistRow.id,
      title: 'Blinding Lights',
      mainAudioPath: audioPath,
      duration: 200,
      variant: 'original',
    }).returning();

    const hashedPassword = await bcrypt.hash('password123', 10);
    const [user] = await db.insert(users).values({
      username: 'elrc_coexist_tester',
      password: hashedPassword,
      role: 'administrator',
      createdAt: new Date(),
      updatedAt: new Date(),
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
      // Provider chain has LRCLIB first for .lrc, followed by NetEase cloudsearch fallback for .elrc.lrc
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(baseUrl)) return originalFetch(input, init);
        if (url.startsWith('https://lrclib.net/api/get')) {
          return jsonResponse({
            id: 300111,
            trackName: 'Blinding Lights',
            artistName: 'The Weeknd',
            duration: 200,
            instrumental: false,
            syncedLyrics: SAMPLE_SYNCED_LRC,
          });
        }
        if (url.includes('interface.music.163.com/eapi/search/song/list/page')) {
          return jsonResponse({ code: 405, msg: 'rate limited' });
        }
        if (url.includes('music.163.com/api/cloudsearch/pc')) {
          return jsonResponse({
            code: 200,
            result: { songs: [{ id: 1406633327, name: 'Blinding Lights', ar: [{ name: 'The Weeknd' }], dt: 200000 }] },
          });
        }
        if (url.includes('interface.music.163.com/eapi/song/lyric/v1')) {
          return jsonResponse({ code: 200, yrc: { lyric: SAMPLE_YRC }, lrc: { lyric: SAMPLE_SYNCED_LRC } });
        }
        return jsonResponse({ code: 200, data: { resources: [], info: [], lists: [] } });
      }) as typeof fetch;

      const refetchRes = await originalFetch(`${baseUrl}/api/songs/${songRow.id}/lyrics/refetch`, {
        method: 'POST',
        headers: { Cookie: `yimly_token=${token}` },
      });
      assert.strictEqual(refetchRes.status, 200);
      const refetchBody: any = await refetchRes.json();
      assert.strictEqual(refetchBody.hasLrc, true);
      assert.strictEqual(refetchBody.hasElrc, true);
      assert.strictEqual(fs.existsSync(lrcPath), true);
      assert.strictEqual(fs.existsSync(elrcPath), true);

      // Verify both formats are served cleanly and independently
      const elrcResp = await originalFetch(`${baseUrl}/api/songs/${songRow.id}/lyrics?format=elrc`, {
        headers: { Cookie: `yimly_token=${token}` },
      });
      const lrcResp = await originalFetch(`${baseUrl}/api/songs/${songRow.id}/lyrics?format=lrc`, {
        headers: { Cookie: `yimly_token=${token}` },
      });
      assert.strictEqual(elrcResp.status, 200);
      assert.strictEqual(lrcResp.status, 200);
      const elrcText = await elrcResp.text();
      const lrcText = await lrcResp.text();
      assert.ok(elrcText.includes('<00:10.00>'), 'eLRC file must preserve word-level timestamps');
      assert.ok(!lrcText.includes('<00:10.00>'), 'Standard LRC file must remain line-synced');

      // Verify progressive left-to-right word highlighting works on retrieved eLRC
      const firstLineWords = [
        { text: 'Clo', start: 10.0 },
        { text: 'sing', start: 10.6 },
        { text: 'time', start: 11.2 },
      ];
      const intervals = computeWordIntervals(firstLineWords);
      const progressMid = calculateWordProgress(firstLineWords, intervals, 10.9, true, false, false);
      assert.strictEqual(progressMid[0], 100);
      assert.ok(progressMid[1] > 0 && progressMid[1] < 100);
      assert.strictEqual(progressMid[2], 0);
    } finally {
      server.close();
    }
  });
});

