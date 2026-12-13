import test from 'node:test';
import assert from 'node:assert';
import { parseShareUrl, isVideoFile, normalizeDedupeName } from '../ui/quark/quark-api.js';
import { parseAriaSummary } from '../ui/quark/quark-download.js';

test('parseShareUrl 基础分享链接', () => {
  const r = parseShareUrl('https://pan.quark.cn/s/abc123DEF');
  assert.equal(r.pwdId, 'abc123DEF');
  assert.equal(r.passcode, '');
  assert.equal(r.fid, '');
  assert.equal(r.url, 'https://pan.quark.cn/s/abc123DEF');
});

test('parseShareUrl 带提取码和子目录 fid', () => {
  const r = parseShareUrl('https://pan.quark.cn/s/abc123?pwd=12ab#/list/share/0123456789abcdef0123456789abcdef');
  assert.equal(r.pwdId, 'abc123');
  assert.equal(r.passcode, '12ab');
  assert.equal(r.fid, '0123456789abcdef0123456789abcdef');
  assert.equal(r.url, 'https://pan.quark.cn/s/abc123?pwd=12ab');
});

test('parseShareUrl 拒绝非夸克链接', () => {
  assert.throws(() => parseShareUrl('https://example.com/s/abc'), /仅支持/);
  assert.throws(() => parseShareUrl(''), /为空/);
  assert.throws(() => parseShareUrl('not a url'), /无效/);
});

test('isVideoFile 视频扩展名', () => {
  assert.ok(isVideoFile('EP01.mkv'));
  assert.ok(isVideoFile('a.MP4'));
  assert.ok(isVideoFile('x.ts'));
  assert.ok(!isVideoFile('cover.jpg'));
  assert.ok(!isVideoFile('notes.txt'));
  assert.ok(!isVideoFile('noext'));
});

test('normalizeDedupeName 去除重名后缀', () => {
  assert.equal(normalizeDedupeName('EP01 (1).mp4'), 'EP01.mp4');
  assert.equal(normalizeDedupeName('EP01 (12).mkv'), 'EP01.mkv');
  assert.equal(normalizeDedupeName('EP01.mp4'), 'EP01.mp4');
  assert.equal(normalizeDedupeName('S01E01 (1080p).mp4'), 'S01E01 (1080p).mp4');
});

test('parseAriaSummary 解析 aria2 汇总行', () => {
  const p = parseAriaSummary('[#8f3a12 184MiB/512MiB(36%) CN:16 DL:32MiB ETA:10s]');
  assert.equal(p.totalBytes, 512 * 1024 ** 2);
  assert.equal(p.downloadedBytes, 184 * 1024 ** 2);
  assert.equal(p.progress, 36);
  assert.equal(p.speed, 32 * 1024 ** 2);
  assert.equal(p.eta, 10);
});

test('parseAriaSummary 支持 KiB 与无 ETA', () => {
  const p = parseAriaSummary('[#abc 1.5KiB/2.0KiB(75%) CN:1 DL:512B]');
  assert.equal(p.totalBytes, Math.round(2.0 * 1024));
  assert.equal(p.speed, 512);
  assert.equal(p.eta, 0);
});

test('parseAriaSummary 忽略非进度行', () => {
  assert.equal(parseAriaSummary('06/13 12:00:00 [NOTICE] Download complete'), null);
});

import { selectFilesByCapacity } from '../ui/quark/quark-sync.js';

test('容量分批: 只挑放得下的文件', () => {
  const GB = 1024 ** 3;
  const cap = { total: 10 * GB, used: 0.38 * GB, free: 9.62 * GB };
  const files = [{ size: 1 * GB }, { size: 8 * GB }, { size: 1.7 * GB }];
  const { picked, skipped } = selectFilesByCapacity(files, cap);
  assert.equal(picked.length, 2);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].size, 1.7 * GB);
});

test('容量分批: 超大文件不阻塞后续小文件', () => {
  const GB = 1024 ** 3;
  const cap = { total: 10 * GB, free: 5 * GB };
  const files = [{ size: 12 * GB }, { size: 1 * GB }, { size: 2 * GB }];
  const { picked, skipped } = selectFilesByCapacity(files, cap);
  assert.deepEqual(picked.map(f => f.size), [1 * GB, 2 * GB]);
  assert.deepEqual(skipped.map(f => f.size), [12 * GB]);
});

test('容量分批: 无可用空间时全部跳过', () => {
  const cap = { total: 10 * 1024 ** 3, free: 0 };
  const { picked } = selectFilesByCapacity([{ size: 100 }], cap);
  assert.equal(picked.length, 0);
});

import { parseEpisodeInfo, sortQuarkFiles } from '../ui/quark/quark-sync.js';

test('parseEpisodeInfo 支持 SxxExx/第x集/[x]', () => {
  assert.deepEqual(parseEpisodeInfo('Ling.Cage.S02E10.2160p.mp4'), { season: 2, episode: 10 });
  assert.equal(parseEpisodeInfo('某剧 第3集.mp4').episode, 3);
  assert.equal(parseEpisodeInfo('动画 [05] 1080p.mkv').episode, 5);
  assert.equal(parseEpisodeInfo('EP07.mp4').episode, 7);
});

test('sortQuarkFiles 自然序: 集数按数值排序', () => {
  const files = [
    { name: 'S02E10.mp4', size: 10 },
    { name: 'S02E2.mp4', size: 20 },
    { name: 'S01E1.mp4', size: 30 },
    { name: 'S02E1.mp4', size: 40 },
  ];
  const sorted = sortQuarkFiles(files, 'natural').map(f => f.name);
  assert.deepEqual(sorted, ['S01E1.mp4', 'S02E1.mp4', 'S02E2.mp4', 'S02E10.mp4']);
});

test('sortQuarkFiles 最新优先与小文件优先', () => {
  const files = [{ name: 'S02E01.mp4', size: 100 }, { name: 'S02E02.mp4', size: 50 }, { name: 'S02E03.mp4', size: 80 }];
  assert.deepEqual(sortQuarkFiles(files, 'latest').map(f => f.name), ['S02E03.mp4', 'S02E02.mp4', 'S02E01.mp4']);
  assert.deepEqual(sortQuarkFiles(files, 'smallest').map(f => f.name), ['S02E02.mp4', 'S02E03.mp4', 'S02E01.mp4']);
});

test('parseEpisodeInfo 纯数字集名与年份区分', () => {
  assert.equal(parseEpisodeInfo('004.mp4').episode, 4);
  assert.equal(parseEpisodeInfo('189.mp4').episode, 189);
  assert.equal(parseEpisodeInfo('196.4K.HEVC-GM.mp4').episode, 196);
  assert.equal(parseEpisodeInfo('2025.2160p.WEB-DL.mp4').episode, null);
});
