/**
 * 夸克分享追更引擎:
 * 分享链接 → 递归扫描 → 新文件转存到夸克账号暂存目录 → 扫描暂存目录 → 生成 fndown 下载任务。
 * 只做增量; 去重按 分享fid / 网盘文件名+大小 / 本地同名文件 三层判断。
 * 不删除任何云盘或本地文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  QuarkClient, parseShareUrl, walkShareVideos, walkAccountVideos, isVideoFile,
  normalizeDedupeName,
} from './quark-api.js';

const MAX_SEEN = 3000;
const MAX_LEDGER = 3000;
const pad2 = (n) => String(n).padStart(2, '0');
const nowStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
};

const sanitizeDir = (s) => String(s || 'quark')
  .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, 80) || 'quark';

const trimObj = (obj, max) => {
  const keys = Object.keys(obj);
  if (keys.length <= max) return obj;
  keys.sort((a, b) => (obj[a].at || 0) - (obj[b].at || 0));
  for (const k of keys.slice(0, keys.length - max)) delete obj[k];
  return obj;
};



const normalizeSeasons = (v) => {
  const arr = Array.isArray(v) ? v : String(v || '').split(/[,，\s]+/);
  const out = [];
  for (const x of arr) {
    const m = String(x).match(/^(\d{1,2})\s*[-~至]\s*(\d{1,2})$/);
    if (m) {
      const a = parseInt(m[1], 10), b = parseInt(m[2], 10);
      for (let n = Math.min(a, b); n <= Math.max(a, b); n++) {
        if (n > 0 && n < 100 && !out.includes(n)) out.push(n);
      }
      continue;
    }
    const n = parseInt(x, 10);
    if (Number.isInteger(n) && n > 0 && n < 100 && !out.includes(n)) out.push(n);
  }
  return out;
};

// 扫描本地已下载剧集, 用于自动续集 (按季/集)
const scanLocalEpisodes = (root) => {
  const bySeason = new Map();
  const all = new Set();
  let files = 0;
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let list = [];
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of list) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (isVideoFile(ent.name) && !ent.name.endsWith('.part')) {
        files++;
        const info = parseEpisodeInfo(ent.name);
        if (info.episode !== null) {
          const sk = info.season || 0;
          all.add(sk + ':' + info.episode);
          bySeason.set(sk, Math.max(bySeason.get(sk) || 0, info.episode));
        }
      }
    }
  };
  walk(root, 0);
  return { bySeason, all, files };
};

// ── 下载顺序: 解析季/集, 支持自然序/最新优先/小文件优先/AI 排序 ──
const _cnNum = { '一':1,'二':2,'三':3,'四':4,'五':5,'六':6,'七':7,'八':8,'九':9,'十':10 };
export const parseEpisodeInfo = (name) => {
  const base = String(name || '');
  let season = null, episode = null;
  let m = base.match(/[Ss](\d{1,2})[Ee](\d{1,3})/);
  if (m) { season = parseInt(m[1], 10); episode = parseInt(m[2], 10); }
  if (episode === null) {
    m = base.match(/第\s*(\d{1,3}|[一二三四五六七八九十])\s*[集话話期]/);
    if (m) episode = _cnNum[m[1]] || parseInt(m[1], 10) || null;
  }
  if (episode === null) {
    m = base.match(/\b(?:EP?|Episode)[ ._-]?(\d{1,3})\b/i);
    if (m) episode = parseInt(m[1], 10);
  }
  if (episode === null) {
    m = base.match(/[\[(【]\s*(\d{1,3})\s*[\])】]/);
    if (m) episode = parseInt(m[1], 10);
  }
  if (episode === null) {
    // 纯数字集名: "004.mp4" / "189.mp4" / "196.4K.HEVC-GM.mp4" (排除 4 位年份/分辨率)
    const stem = base.replace(/\.[^.]+$/, '');
    m = stem.match(/^(\d{1,3})(?=[.\s_\-]|$)/);
    if (m) episode = parseInt(m[1], 10);
  }
  return { season, episode };
};

const _cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export const sortQuarkFiles = (files, mode = 'natural') => {
  const arr = [...files];
  if (mode === 'smallest') return arr.sort((a, b) => (a.size || 0) - (b.size || 0));
  const info = new Map(arr.map(f => [f, parseEpisodeInfo(f.name)]));
  const byEp = (a, b) => {
    const ia = info.get(a), ib = info.get(b);
    const sa = ia.season ?? 1, sb = ib.season ?? 1;
    if (sa !== sb) return _cmp(sa, sb);
    const ea = ia.episode, eb = ib.episode;
    if (ea !== null && eb !== null && ea !== eb) return _cmp(ea, eb);
    if (ea !== null && eb === null) return -1;
    if (ea === null && eb !== null) return 1;
    return String(a.relPath || a.name).localeCompare(String(b.relPath || b.name), 'zh-CN', { numeric: true });
  };
  arr.sort(byEp);
  return mode === 'latest' ? arr.reverse() : arr;
};

// 按云盘可用容量挑选可转存文件; 放不下的留给下一批
export const selectFilesByCapacity = (files, cap, { reserveMin = 200 * 1024 * 1024, reserveRatio = 0.03 } = {}) => {
  const reserve = Math.max(reserveMin, Math.round((cap.total || 0) * reserveRatio));
  let budget = Math.max(0, (cap.free || 0) - reserve);
  const picked = [];
  const skipped = [];
  for (const f of files) {
    if ((f.size || 0) > budget) { skipped.push(f); continue; }
    picked.push(f);
    budget -= (f.size || 0);
  }
  return { picked, skipped, budget, reserve };
};

const friendlyQuarkError = (msg) => {
  const m = String(msg || '');
  if (/capacity\s*limit/i.test(m)) return '夸克网盘容量不足：请清空夸克回收站或删除云盘旧文件后重试';
  if (/自己的分享/.test(m)) return m + '（请使用其他人创建的分享链接）';
  if (/share.*(invalid|expire|not\s*found)|失效|过期/i.test(m)) return '分享链接已失效，请检查链接和提取码';
  if (/cookie|login|登录/i.test(m) && /无效|expire|invalid/i.test(m)) return '夸克登录已失效，请重新扫码登录';
  return m;
};

export const createQuarkSync = (ctx) => {
  const jobs = new Map(); // subId -> {state, startedAt, message, newFiles, newTasks}
  const stokenCache = new Map(); // pwdId -> stoken

  const cfg = () => ctx.getConfig();
  const subs = () => (cfg().quarkSubscriptions || []);

  const persist = () => ctx.saveConfig();

  const client = () => {
    const cookie = ctx.readQuarkCookie();
    if (!cookie) throw new Error('未登录夸克, 请先扫码登录');
    return new QuarkClient(cookie);
  };

  const publicSub = (s) => ({
    id: s.id,
    name: s.name,
    shareUrl: s.shareUrl,
    savePath: s.savePath,
    localDir: s.localDir,
    enabled: s.enabled !== false,
    deleteAfterDownload: s.deleteAfterDownload !== false,
    order: s.order || 'natural',
    skipSeasons: s.skipSeasons || [],
    startEpisode: s.startEpisode || 0,
    autoStart: s.autoStart !== false,
    createdAt: s.createdAt,
    lastCheckAt: s.lastCheckAt || 0,
    lastResult: s.lastResult || null,
    trackedFiles: Object.keys(s.seenShare || {}).length,
    downloadedFiles: Object.keys(s.ledger || {}).length,
    running: Boolean(jobs.get(s.id) && jobs.get(s.id).state === 'running'),
    job: jobs.get(s.id) || null,
  });

  const runCheck = async (sub) => {
    const job = { state: 'running', startedAt: Date.now(), message: '', newFiles: 0, newTasks: 0 };
    jobs.set(sub.id, job);
    const c = client();
    try {
      let stoken = stokenCache.get(sub.pwdId);
      if (!stoken) {
        stoken = await c.shareToken(sub.pwdId, sub.passcode || '');
        stokenCache.set(sub.pwdId, stoken);
      }
      let shareVideos;
      try {
        shareVideos = await walkShareVideos(c, sub.pwdId, stoken, sub.rootFid || '0');
      } catch (e) {
        // stoken 过期时重取一次
        stoken = await c.shareToken(sub.pwdId, sub.passcode || '');
        stokenCache.set(sub.pwdId, stoken);
        shareVideos = await walkShareVideos(c, sub.pwdId, stoken, sub.rootFid || '0');
      }
      sub.seenShare = sub.seenShare || {};
      const skipSet = new Set((sub.skipSeasons || []).map(Number));
      const isSkippedSeason = (f) => {
        const { season } = parseEpisodeInfo(f.name);
        return season !== null && skipSet.has(season);
      };
      const startEp = Number(sub.startEpisode) || 0;
      const autoStart = sub.autoStart !== false;
      const localRoot0 = path.join(ctx.getDownloadPath(), sanitizeDir(sub.localDir || sub.name));
      const localInfo = autoStart ? scanLocalEpisodes(localRoot0) : { bySeason: new Map(), all: new Set(), files: 0 };
      let localSkipped = 0;
      const newFiles = shareVideos.filter(v => {
        if (sub.seenShare[v.fid]) return false;
        if (isSkippedSeason(v)) return false;
        const info = parseEpisodeInfo(v.name);
        if (startEp > 0 && info.episode !== null && info.episode < startEp) return false;
        if (autoStart && info.episode !== null) {
          const sk = info.season || 0;
          if (localInfo.all.has(sk + ':' + info.episode)) { localSkipped++; return false; }
          const maxS = localInfo.bySeason.get(sk) || 0;
          if (maxS > 0 && info.episode <= maxS) { localSkipped++; return false; }
        }
        return true;
      });
      job.message = `分享内视频 ${shareVideos.length} 个, 待下载 ${newFiles.length} 个`;
      if (localSkipped > 0) job.message += `（本地已有跳过 ${localSkipped} 个）`;
      if (startEp > 0) job.message += `，起始集 ${startEp}`;

      // 按订阅设置的顺序整理 (自然季集序 / 最新优先 / 小文件优先 / AI)
      const mode = sub.order || 'natural';
      let orderedFiles = sortQuarkFiles(newFiles, mode === 'ai' ? 'natural' : mode);
      if (mode === 'ai' && orderedFiles.length > 1 && typeof ctx.aiSortFiles === 'function') {
        try {
          const aiOrder = await ctx.aiSortFiles(orderedFiles);
          if (Array.isArray(aiOrder) && aiOrder.length === orderedFiles.length) {
            const seen = new Set();
            const reordered = [];
            for (const i of aiOrder) {
              if (Number.isInteger(i) && i >= 0 && i < orderedFiles.length && !seen.has(i)) {
                seen.add(i); reordered.push(orderedFiles[i]);
              }
            }
            for (let i = 0; i < orderedFiles.length; i++) if (!seen.has(i)) reordered.push(orderedFiles[i]);
            if (reordered.length === orderedFiles.length) orderedFiles = reordered;
          }
        } catch (e) { ctx.log('[quark] AI 排序失败, 使用自然顺序:', e.message); }
      }

      // 容量感知分批: 只转存当前可用空间放得下的一批; 下载完成并清理云盘副本后继续下一批
      let transferFiles = newFiles;
      if (newFiles.length > 0) {
        let cap = null;
        try { cap = await c.capacity(); } catch (e) { ctx.log('[quark] 容量查询失败:', e.message); }
        if (cap && cap.total > 0) {
          const gb = (n) => (n / 1024 / 1024 / 1024).toFixed(2) + 'GB';
          const { picked } = selectFilesByCapacity(orderedFiles, cap);
          transferFiles = picked;
          job.message += `；云盘可用 ${gb(cap.free)}/${gb(cap.total)}，本批转存 ${picked.length} 个`;
          if (picked.length < newFiles.length) {
            job.message += `，剩余 ${newFiles.length - picked.length} 个待下批`;
          }
          if (picked.length === 0) {
            const maxOne = Math.max(...newFiles.map(f => f.size));
            throw new Error(`待转存文件超出云盘可用空间（可用 ${gb(cap.free)}，单个最大 ${gb(maxOne)}）：请清理云盘容量或升级夸克会员`);
          }
        }
      }

      // 按分享内相对目录分组转存, 保留季/子目录结构, 避免同名文件互相覆盖
      const groups = new Map();
      for (const f of transferFiles) {
        const relDir = path.posix.dirname(String(f.relPath || f.name));
        const key = relDir === '.' ? '' : relDir;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(f);
      }
      const saveRoot0 = String(sub.savePath || '/追剧').replace(/\/+$/, '') || '/追剧';
      const saveRoot = saveRoot0.startsWith('/') ? saveRoot0 : '/' + saveRoot0;
      for (const [relDir, files] of groups) {
        const targetPath = relDir ? saveRoot + '/' + relDir : saveRoot;
        const toFid = await c.ensureDir(targetPath);
        for (let i = 0; i < files.length; i += 100) {
          const batch = files.slice(i, i + 100);
          const taskId = await c.saveShare({
            pwdId: sub.pwdId,
            stoken,
            fidList: batch.map(f => f.fid),
            tokenList: batch.map(f => f.shareFidToken),
            toPdirFid: toFid,
          });
          await c.waitTask(taskId);
          for (const f of batch) {
            sub.seenShare[f.fid] = { name: f.name, size: f.size, at: Date.now() };
          }
          job.newFiles += batch.length;
        }
      }
      trimObj(sub.seenShare, MAX_SEEN);

      // 扫描账号暂存目录, 找出尚未生成下载任务的文件
      const toFid = await c.ensureDir(saveRoot);
      const accountVideos = await walkAccountVideos(c, toFid);
      const localRoot = path.join(ctx.getDownloadPath(), sanitizeDir(sub.localDir || sub.name));
      sub.ledger = sub.ledger || {};
      // 只处理属于本分享的文件 (按 名称归一化+大小 匹配), 防止误下载/误删暂存目录里的其他来源文件
      const shareKeys = new Set(Object.values(sub.seenShare || {})
        .map(v => normalizeDedupeName(v.name) + '|' + v.size));
      // 先筛选, 再按订阅设定顺序排序, 最后按序创建任务 (否则云盘列表顺序决定下载顺序)
      const candidates = [];
      for (const v of accountVideos) {
        const relPath = String(v.relPath || v.name);
        const key = relPath + '|' + v.size;
        if (sub.ledger[key]) continue;
        const nameKey = normalizeDedupeName(path.posix.basename(relPath)) + '|' + v.size;
        if (!shareKeys.has(nameKey)) continue;
        if (skipSet.size > 0 && isSkippedSeason(v)) { sub.ledger[key] = { taskId: '', at: Date.now(), note: 'skipped-season' }; continue; }
        // 云盘暂存里可能残留设置起始集之前转存的文件, 建任务前再过滤一次
        const epInfo = parseEpisodeInfo(path.posix.basename(relPath));
        if (startEp > 0 && epInfo.episode !== null && epInfo.episode < startEp) {
          sub.ledger[key] = { taskId: '', at: Date.now(), note: 'before-start' };
          continue;
        }
        if (autoStart && epInfo.episode !== null) {
          const sk = epInfo.season || 0;
          const maxS = localInfo.bySeason.get(sk) || 0;
          if (localInfo.all.has(sk + ':' + epInfo.episode) || (maxS > 0 && epInfo.episode <= maxS)) {
            sub.ledger[key] = { taskId: '', at: Date.now(), note: 'local-exists' };
            continue;
          }
        }
        const localFile = path.join(localRoot, ...relPath.split('/').map(sanitizeDir));
        try {
          if (fs.existsSync(localFile) && (v.size === 0 || fs.statSync(localFile).size >= v.size * 0.99)) {
            sub.ledger[key] = { taskId: '', at: Date.now(), note: 'local-exists' };
            continue;
          }
        } catch (e) { /* 继续建任务 */ }
        candidates.push({ v, relPath, key, localFile });
      }
      const wrapped = candidates.map((c, i) => ({
        name: path.posix.basename(c.relPath), relPath: c.relPath, size: c.v.size, _idx: i, _c: c,
      }));
      let ordered = wrapped;
      if (mode === 'ai') {
        const rank = new Map();
        orderedFiles.forEach((f, i) => {
          const rp = String(f.relPath || f.name);
          rank.set(normalizeDedupeName(path.posix.basename(rp)) + '|' + f.size, i);
        });
        ordered = wrapped.slice().sort((a, b) => {
          const ka = normalizeDedupeName(path.posix.basename(a.relPath)) + '|' + a.size;
          const kb = normalizeDedupeName(path.posix.basename(b.relPath)) + '|' + b.size;
          const ra = rank.has(ka) ? rank.get(ka) : 1e9;
          const rb = rank.has(kb) ? rank.get(kb) : 1e9;
          return ra !== rb ? ra - rb : a._idx - b._idx;
        });
      } else {
        ordered = sortQuarkFiles(wrapped, mode);
      }
      let created = 0;
      for (const w of ordered) {
        const { v, relPath, key } = w._c;
        try {
          const task = ctx.createQuarkTask({ sub, file: { ...v, relPath }, localRoot });
          sub.ledger[key] = { taskId: task.id, at: Date.now() };
          created++;
        } catch (e) {
          ctx.log('[quark] 创建任务失败', relPath, e.message);
        }
      }
      trimObj(sub.ledger, MAX_LEDGER);
      job.newTasks = created;
      job.state = 'done';
      job.message += `, 新建下载任务 ${created} 个`;
      sub.lastCheckAt = Date.now();
      sub.lastResult = { state: 'ok', message: job.message, newFiles: job.newFiles, newTasks: created, at: sub.lastCheckAt };
    } catch (e) {
      const msg = friendlyQuarkError(e.message || String(e));
      job.state = 'error';
      job.message = msg;
      sub.lastCheckAt = Date.now();
      sub.lastResult = { state: 'error', message: msg, at: sub.lastCheckAt };
      ctx.log('[quark] 检查失败', sub.name, msg);
    } finally {
      persist();
    }
    return job;
  };

  return {
    getSubs: () => subs().map(publicSub),
    getSub: (id) => subs().find(s => s.id === id),
    isRunning: (id) => Boolean(jobs.get(id) && jobs.get(id).state === 'running'),

    async accountStatus(force = false) {
      const c = cfg();
      const q = c.quark || {};
      if (!ctx.readQuarkCookie()) return { loggedIn: false, nickname: '' };
      if (!force && q.nickname) return { loggedIn: true, nickname: q.nickname };
      try {
        const info = await client().accountInfo();
        const nickname = info.nickname || '';
        if (nickname) {
          c.quark = { ...(c.quark || {}), nickname, checkedAt: Date.now() };
          persist();
        }
        return { loggedIn: Boolean(nickname), nickname };
      } catch (e) {
        return { loggedIn: false, nickname: '', error: e.message };
      }
    },

    async preview(shareUrl) {
      const parsed = parseShareUrl(shareUrl);
      const c = client();
      const stoken = await c.shareToken(parsed.pwdId, parsed.passcode);
      const { list, title } = await c.shareDetail(parsed.pwdId, stoken, parsed.fid || '0');
      const names = list.map(x => x.file_name);
      return {
        pwdId: parsed.pwdId,
        fid: parsed.fid,
        title: title || '',
        total: list.length,
        videos: names.filter(isVideoFile).length,
        sample: names.slice(0, 10),
      };
    },

    async add({ shareUrl, name, savePath, localDir, enabled = true, deleteAfterDownload, order, skipSeasons, startEpisode, autoStart }) {
      const parsed = parseShareUrl(shareUrl);
      if (subs().some(s => s.pwdId === parsed.pwdId && (s.rootFid || '0') === (parsed.fid || '0'))) {
        throw new Error('该分享已添加');
      }
      const c = client();
      const stoken = await c.shareToken(parsed.pwdId, parsed.passcode);
      const { list, title } = await c.shareDetail(parsed.pwdId, stoken, parsed.fid || '0');
      const rawTitle = String(name || '').trim() || title || parsed.pwdId;
      // 分享标题可能就是一个视频文件名, 去掉扩展名作为订阅/目录名
      const displayName = rawTitle.replace(/\.[A-Za-z0-9]{2,5}$/, '').trim() || rawTitle;
      const defaultSavePath = '/追剧/' + sanitizeDir(displayName);
      let normalizedSavePath = String(savePath || '').trim() || defaultSavePath;
      if (!normalizedSavePath.startsWith('/')) normalizedSavePath = '/' + normalizedSavePath;
      normalizedSavePath = normalizedSavePath.replace(/\/+$/, '') || defaultSavePath;
      const sub = {
        id: 'q_' + crypto.randomUUID().slice(0, 8),
        name: displayName,
        shareUrl: parsed.url,
        pwdId: parsed.pwdId,
        passcode: parsed.passcode,
        rootFid: parsed.fid || '0',
        savePath: normalizedSavePath,
        localDir: String(localDir || '').trim() || sanitizeDir(displayName),
        enabled: enabled !== false,
        order: ['natural','latest','smallest','ai'].includes(order) ? order : 'natural',
        skipSeasons: normalizeSeasons(skipSeasons),
        startEpisode: Math.max(0, parseInt(startEpisode, 10) || 0),
        autoStart: autoStart !== false,
        deleteAfterDownload: deleteAfterDownload === undefined
          ? Boolean(!cfg().quark || cfg().quark.deleteAfterDownload !== false)
          : Boolean(deleteAfterDownload),
        createdAt: Date.now(),
        lastCheckAt: 0,
        lastResult: null,
        seenShare: {},
        ledger: {},
        _counts: { shareRootItems: list.length },
      };
      const c2 = cfg();
      c2.quarkSubscriptions = subs().concat(sub);
      persist();
      ctx.log('[quark] 新增订阅', displayName, parsed.pwdId);
      return publicSub(sub);
    },

    remove(id) {
      const c = cfg();
      const before = (c.quarkSubscriptions || []).length;
      c.quarkSubscriptions = (c.quarkSubscriptions || []).filter(s => s.id !== id);
      if ((c.quarkSubscriptions || []).length === before) throw new Error('订阅不存在');
      jobs.delete(id);
      persist();
      ctx.log('[quark] 删除订阅', id);
      return true;
    },

    setStart(id, { startEpisode, autoStart }) {
      const sub = subs().find(s => s.id === id);
      if (!sub) throw new Error('订阅不存在');
      if (startEpisode !== undefined) sub.startEpisode = Math.max(0, parseInt(startEpisode, 10) || 0);
      if (autoStart !== undefined) sub.autoStart = Boolean(autoStart);
      persist();
      ctx.log('[quark] 起始集', sub.name, sub.startEpisode || 0, '自动续集', sub.autoStart !== false);
      return publicSub(sub);
    },

    setSeasons(id, skipSeasons) {
      const sub = subs().find(s => s.id === id);
      if (!sub) throw new Error('订阅不存在');
      sub.skipSeasons = normalizeSeasons(skipSeasons);
      persist();
      ctx.log('[quark] 跳过季', sub.name, sub.skipSeasons.join(',') || '无');
      return publicSub(sub);
    },

    setOrder(id, order) {
      const sub = subs().find(s => s.id === id);
      if (!sub) throw new Error('订阅不存在');
      if (!['natural','latest','smallest','ai'].includes(order)) throw new Error('无效的下载顺序');
      sub.order = order;
      persist();
      ctx.log('[quark] 下载顺序', sub.name, order);
      return publicSub(sub);
    },

    setCleanup(id, enabled) {
      const sub = subs().find(s => s.id === id);
      if (!sub) throw new Error('订阅不存在');
      sub.deleteAfterDownload = Boolean(enabled);
      persist();
      ctx.log('[quark] 云盘清理', sub.name, sub.deleteAfterDownload ? '开' : '关');
      return publicSub(sub);
    },

    // 后台执行, 立即返回
    check(id) {
      const sub = subs().find(s => s.id === id);
      if (!sub) throw new Error('订阅不存在');
      if (jobs.get(id) && jobs.get(id).state === 'running') {
        return { started: false, message: '正在同步中' };
      }
      runCheck(sub);
      return { started: true };
    },

    checkAll() {
      const list = subs().filter(s => s.enabled !== false);
      let started = 0;
      for (const s of list) {
        if (jobs.get(s.id) && jobs.get(s.id).state === 'running') continue;
        runCheck(s);
        started++;
      }
      return { started, total: list.length };
    },
  };
};
