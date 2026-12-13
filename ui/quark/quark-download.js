/**
 * 夸克直链下载: 优先 aria2c 多线程（绕过单连接限速）, 否则 Node 单流兜底。
 * 夸克直链必须同时携带账号 Cookie 和 /file/download 返回的临时 __puus cookie。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { QUARK_UA } from './quark-api.js';

const UNITS = { B: 1, KB: 1000, MB: 1000 ** 2, GB: 1000 ** 3, TB: 1000 ** 4, KIB: 1024, MIB: 1024 ** 2, GIB: 1024 ** 3, TIB: 1024 ** 4 };
const parseUnit = (v, u) => Math.round(parseFloat(v) * (UNITS[String(u || 'B').toUpperCase()] || 1));

const parseEta = (s) => {
  if (!s || s === '--' || s === 'Unknown') return 0;
  let t = 0;
  const h = s.match(/(\d+)h/), m = s.match(/(\d+)m/), sec = s.match(/(\d+)s/);
  if (h) t += +h[1] * 3600;
  if (m) t += +m[1] * 60;
  if (sec) t += +sec[1];
  return t;
};

// aria2 汇总行: [#gid 1.2GiB/2.3GiB(52%) CN:16 DL:45MiB ETA:24s]
export const parseAriaSummary = (line) => {
  const m = String(line).match(
    /\[#\w+\s+([\d.]+)\s*([KMGTP]?i?B)\/([\d.]+)\s*([KMGTP]?i?B)\((\d+)%\)(?:\s+CN:(\d+))?\s+DL:([\d.]+)\s*([KMGTP]?i?B)(?:\s+ETA:([^\]]+))?\]/
  );
  if (!m) return null;
  return {
    downloadedBytes: parseUnit(m[1], m[2]),
    totalBytes: parseUnit(m[3], m[4]),
    progress: Math.max(0, Math.min(100, parseInt(m[5], 10) || 0)),
    speed: parseUnit(m[7], m[8]),
    eta: parseEta(m[9]),
  };
};

// 用 Range 请求探测直链真实文件大小 (以 CDN 的 Content-Range 为准)
const probeRealSize = async (url, cookie, dlCookie) => {
  try {
    const headers = {
      Cookie: cookie + (dlCookie ? '; ' + dlCookie : ''),
      'User-Agent': QUARK_UA,
      Referer: 'https://pan.quark.cn/',
      Range: 'bytes=0-0',
    };
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
    const cr = res.headers.get('content-range');
    if (cr) {
      const m = String(cr).match(/\/(\d+)\s*$/);
      if (m) return Number(m[1]) || 0;
    }
    const cl = Number(res.headers.get('content-length')) || 0;
    if (res.status === 206 && cl === 1) {
      const m2 = String(cr || '').match(/\/(\d+)/);
      return m2 ? Number(m2[1]) : 0;
    }
    return cl;
  } catch (e) { return 0; }
};


// 从 aria2 控制文件恢复已完成分片, 避免重启后整文件重下
const seedDoneFromAria2 = (aria2Path, total, chunkSize, chunks, chunkLen) => {
  const out = new Set();
  try {
    const b = fs.readFileSync(aria2Path);
    if (b.length < 38) return out;
    if (b.readUInt16BE(0) !== 1) return out;
    const extLen = b.readUInt32BE(2);
    let off = 6 + extLen + 20;
    const pieceLen = b.readUInt32BE(off); off += 4;
    const totalLen = Number(b.readBigUInt64BE(off)); off += 8;
    if (!pieceLen || totalLen !== total) return out;
    const bitfield = b.subarray(off);
    const pieceDone = (pi) => (bitfield[pi >> 3] & (0x80 >> (pi & 7))) !== 0;
    for (let i = 0; i < chunks; i++) {
      const s0 = i * chunkSize, e0 = s0 + chunkLen(i);
      const first = Math.floor(s0 / pieceLen), last = Math.ceil(e0 / pieceLen) - 1;
      let all = true;
      for (let pi = first; pi <= last; pi++) { if (!pieceDone(pi)) { all = false; break; } }
      if (all) out.add(i);
    }
  } catch (e) { /* 无控制文件或格式不符 */ }
  return out;
};

// 速度平滑: 4 秒滑动窗口, 无增长时保持窗口内平均, 超窗后归零
const makeSpeedMeter = (windowMs = 4000) => {
  const samples = [];
  let peak = 0;
  return (bytes) => {
    const now = Date.now();
    bytes = Math.max(bytes, peak);  // aria2 汇总行可能滞后于实际大小, 避免速度回落为 0
    peak = bytes;
    samples.push({ t: now, b: bytes });  // 每次心跳都记样本, 窗口按真实时间平均
    while (samples.length > 2 && now - samples[0].t > windowMs) samples.shift();
    if (samples.length > 120) samples.splice(0, samples.length - 120);
    const first = samples[0];
    const dt = (now - first.t) / 1000;
    if (dt < 0.5 || bytes <= first.b) return 0;
    return Math.round((bytes - first.b) / dt);
  };
};

// 分段并发下载: 每段独立 Range 请求, 失败自动刷新直链重试 (专门对付尾段卡死)
const runChunkedFetch = async ({ client, fid, url, cookie, dlCookie, dir, partName, expectedSize, concurrency = 16, chunkSize = 2 * 1024 * 1024, signal, onProgress }) => {
  const total = Number(expectedSize) || 0;
  if (!total) throw new Error('缺少文件大小, 无法分段下载');
  const partPath = path.join(dir, partName);
  const mapPath = partPath + '.chunks.json';
  const chunks = Math.ceil(total / chunkSize);
  let done = new Set();
  try {
    const j = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
    if (j && j.total === total && Array.isArray(j.done)) done = new Set(j.done.filter(n => Number.isInteger(n) && n >= 0 && n < chunks));
  } catch (e) { /* 新下载 */ }
  fs.mkdirSync(dir, { recursive: true });
  try { const fd0 = fs.openSync(partPath, 'a'); fs.closeSync(fd0); fs.truncateSync(partPath, total); } catch (e) { /* 忽略 */ }
  const chunkLen = (i) => Math.min(chunkSize, total - i * chunkSize);
  if (done.size < chunks) {
    const seeded = seedDoneFromAria2(partPath.replace(/\.chunked$/, '.aria2'), total, chunkSize, chunks, chunkLen);
    let added = 0;
    for (const i of seeded) if (!done.has(i)) { done.add(i); added++; }
    if (added) console.log('[quark] chunked seed from aria2:', added, 'chunks, total done', done.size, '/', chunks);
  }
  let baseBytes = 0;
  for (const i of done) baseBytes += chunkLen(i);
  const partial = new Map();
  const currentBytes = () => { let b = baseBytes; for (const v of partial.values()) b += v; return b; };
  const saveMap = () => { try { fs.writeFileSync(mapPath, JSON.stringify({ total, done: [...done] })); } catch (e) { /* 忽略 */ } };
  let curUrl = url, curDl = dlCookie;
  let lastRefresh = Date.now();
  let refreshing = null;
  const refresh = async () => {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try { const r = await client.downloadUrl(fid); curUrl = r.url; curDl = r.dlCookie; } catch (e) { /* 沿用旧链接 */ }
      lastRefresh = Date.now();
      refreshing = null;
    })();
    return refreshing;
  };
  const refreshIfStale = async () => { if (Date.now() - lastRefresh > 20000) await refresh(); };
  let next = 0;
  const speedMeter = makeSpeedMeter(4000);
  const emit = () => {
    const nowBytes = currentBytes();
    const speed = speedMeter(nowBytes);
    onProgress({ downloadedBytes: nowBytes, totalBytes: total, progress: Math.min(99, Math.floor(nowBytes * 100 / total)), speed, eta: speed ? Math.round((total - nowBytes) / speed) : 0 });
  };
  emit();
  const worker = async () => {
    for (;;) {
      if (signal && signal.aborted) throw Object.assign(new Error('已停止'), { name: 'AbortError' });
      const i = next++;
      if (i >= chunks) return;
      if (done.has(i)) continue;
      await refreshIfStale();
      const start = i * chunkSize;
      const need = chunkLen(i);
      const end = start + need - 1;
      let got = 0, ok = false, lastErr = null;
      partial.set(i, 0);
      for (let att = 0; att < 4 && !ok; att++) {
        if (signal && signal.aborted) throw Object.assign(new Error('已停止'), { name: 'AbortError' });
        if (att === 2) { try { await refresh(); } catch (e) { /* 沿用旧链接 */ } }
        const from = start + got;
        const ctrl = new AbortController();
        const onOuterAbort = () => ctrl.abort();
        if (signal) signal.addEventListener('abort', onOuterAbort, { once: true });
        let idleTimer = null;
        const bumpIdle = () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => ctrl.abort(), 25000); };
        bumpIdle();
        try {
          const res = await fetch(curUrl, {
            headers: {
              Range: 'bytes=' + from + '-' + end,
              Cookie: cookie + (curDl ? '; ' + curDl : ''),
              'User-Agent': QUARK_UA,
              Referer: 'https://pan.quark.cn/',
            },
            signal: ctrl.signal,
          });
          if (res.status === 200) throw new Error('Range not supported');
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const fd = fs.openSync(partPath, 'r+');
          let lastEmitAt = Date.now();
          try {
            const reader = res.body.getReader();
            for (;;) {
              bumpIdle();
              const r0 = await reader.read();
              if (r0.done) break;
              const v = r0.value;
              fs.writeSync(fd, v, 0, v.length, from + got);
              got += v.length;
              partial.set(i, got);
              const now0 = Date.now();
              if (now0 - lastEmitAt > 300) { lastEmitAt = now0; emit(); }
            }
          } finally { fs.closeSync(fd); }
          if (got !== need) throw new Error('short chunk ' + got + '/' + need);
          partial.delete(i);
          baseBytes += need;
          done.add(i); saveMap(); emit();
          ok = true;
        } catch (e) {
          lastErr = e;
          if (signal && signal.aborted) throw Object.assign(new Error('已停止'), { name: 'AbortError' });
          await new Promise(r => setTimeout(r, 600));
        } finally {
          clearTimeout(idleTimer);
          if (signal) signal.removeEventListener('abort', onOuterAbort);
        }
      }
      if (!ok) { partial.delete(i); emit(); throw lastErr || new Error('分段下载失败'); }
    }
  };
  const heartbeat = setInterval(emit, 2000);
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, chunks) }, () => worker()));
  } finally { clearInterval(heartbeat); }
  try { fs.unlinkSync(mapPath); } catch (e) { /* 忽略 */ }
  return partPath;
};

const moveIntoPlace = (partPath, dest) => {
  try { fs.renameSync(partPath, dest); } catch (e) {
    try { fs.copyFileSync(partPath, dest); fs.unlinkSync(partPath); } catch (e2) { throw e2; }
  }
  try { fs.unlinkSync(partPath + '.aria2'); } catch (e) { /* 无控制文件 */ }
};

const abortError = () => Object.assign(new Error('已停止'), { name: 'AbortError' });

const runAria2 = ({ aria2cPath, url, cookie, dlCookie, dir, partName, connections, expectedSize, signal, onProgress, allowSlow = false }) =>
  new Promise((resolve, reject) => {
    const hdrs = [
      '--header=Cookie: ' + cookie + (dlCookie ? '; ' + dlCookie : ''),
      '--header=User-Agent: ' + QUARK_UA,
      '--referer=https://pan.quark.cn/',
    ];
    const base = [
      '-' + 'x' + connections, '-' + 's' + connections, '-k1M',
      '--file-allocation=none', '--max-tries=5', '--retry-wait=2', '-c',
      '--timeout=20', '--connect-timeout=10', '--http-accept-gzip=false',
      '--console-log-level=warn', '--summary-interval=1', '--allow-overwrite=true',
      ...(allowSlow ? [] : ['--lowest-speed-limit=1M']),
      '-d', dir, '-o', partName, ...hdrs, url,
    ];
    const speedMeter = makeSpeedMeter(4000);
    const spawnOne = (args) => {
      const proc = spawn(aria2cPath, args, { windowsHide: true });
      let buf = '';
      const feed = (chunk) => {
        buf += chunk.toString('utf8');
        const parts = buf.split(/[\r\n]+/);
        buf = parts.pop() || '';
        for (const line of parts) {
          const p = parseAriaSummary(line);
          if (!p) continue;
          const sp = speedMeter(p.downloadedBytes);
          onProgress({ ...p, speed: sp, eta: (expectedSize && sp) ? Math.max(0, Math.round((expectedSize - p.downloadedBytes) / sp)) : 0 });
        }
      };
      proc.stdout.on('data', feed);
      proc.stderr.on('data', feed);
      return proc;
    };
    // 汇总行在非 TTY 下可能不输出: 另按 .part 文件大小每秒采样一次
    const partFull = path.join(dir, partName);
    let lastSize = 0;
    let lastT = Date.now();
    let lastChangeAt = Date.now();
    let winT = Date.now();
    let winBytes = 0;
    let slowAccum = 0;
    let winInit = false;
    let switching = false;
    let samplerErrShown = false;
    let dbgAt = 0;
    const sampler = setInterval(() => {
      try {
        const st = fs.statSync(partFull);
        const now = Date.now();
        const dt = Math.max(0.2, (now - lastT) / 1000);
        const delta = Math.max(0, st.size - lastSize);
        const speed = speedMeter(st.size);
        if (!winInit) { winBytes = st.size; winT = now; winInit = true; }
        if (now - dbgAt > 10000) { dbgAt = now; const el=(now-winT)/1000; console.log('[quark] sample size=', st.size, 'inst=', speed, 'avg=', el>0?Math.round((st.size-winBytes)/el):0, 'allowSlow=', allowSlow, 'switching=', switching); }
        if (!switching && !allowSlow && !signal?.aborted) {
          // 快速模式: 本次尝试的长期平均速度 <50KB/s 且已跑满 30s, 或完全停滞 30s 即换链路
          const elapsed = (now - winT) / 1000;
          if (elapsed >= 30) {
            const overall = (st.size - winBytes) / Math.max(1, elapsed);
            if (overall < 50 * 1024 || (delta === 0 && now - lastChangeAt > 30000)) {
              console.log('[quark] aria2 slow/stalled, switching link');
              const p0 = proc;
              try { p0.kill('SIGTERM'); } catch (e) {}
              // aria2 在慢连接上收尾分片可能很久, 5s 后强杀
              setTimeout(() => { try { if (p0.exitCode === null) p0.kill('SIGKILL'); } catch (e) {} }, 5000);
              switching = true;
              lastChangeAt = now;
            }
          }
        }
        lastSize = st.size;
        lastT = now;
        onProgress({
          downloadedBytes: st.size,
          totalBytes: expectedSize || 0,
          progress: expectedSize ? Math.max(0, Math.min(99, Math.floor(st.size * 100 / expectedSize))) : 0,
          speed,
          eta: (expectedSize && speed) ? Math.max(0, Math.round((expectedSize - st.size) / speed)) : 0,
        });
      } catch (e) {
        if (!samplerErrShown) { console.log('[quark] sampler stat failed:', partFull, e.message); samplerErrShown = true; }
      }
    }, 1000);
    let proc = spawnOne(base);
    const onAbort = () => { try { proc.kill('SIGTERM'); } catch (e) {} };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const finish = (err, procRef) => {
      clearInterval(sampler);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) return reject(err);
      const partPath = path.join(dir, partName);
      try {
        const st = fs.statSync(partPath);
        if (st.size <= 0) return reject(new Error('下载完成但文件为空'));
        if (expectedSize && Math.abs(st.size - expectedSize) / expectedSize > 0.02) {
          // 云端登记大小与直链实际大小可能不一致, 以 aria2 成功退出为准
          console.warn('[quark] size mismatch, expected', expectedSize, 'got', st.size);
        }
      } catch (e) { return reject(new Error('下载完成但未找到文件')); }
      resolve(partPath);
    };
    proc.on('error', (e) => finish(e));
    proc.on('close', (code) => {
      if (signal && signal.aborted) return finish(abortError());
      if (code === 0) return finish(null);
      finish(new Error('aria2c 下载失败, exit ' + code));
    });
  });

const runNodeStream = async ({ url, cookie, dlCookie, dir, partName, expectedSize, signal, onProgress }) => {
  const partPath = path.join(dir, partName);
  let startSize = 0;
  try { startSize = fs.statSync(partPath).size; } catch (e) {}
  const headers = {
    Cookie: cookie + (dlCookie ? '; ' + dlCookie : ''),
    'User-Agent': QUARK_UA,
    Referer: 'https://pan.quark.cn/',
  };
  if (startSize > 0) headers.Range = 'bytes=' + startSize + '-';
  const res = await fetch(url, { headers, signal });
  if (!res.ok && res.status !== 206) throw new Error('下载请求失败 HTTP ' + res.status);
  let append = startSize > 0 && res.status === 206;
  if (startSize > 0 && res.status === 200) startSize = 0;
  const total = (Number(res.headers.get('content-length')) || 0) + (append ? startSize : 0) || expectedSize || 0;
  const out = fs.createWriteStream(partPath, { flags: append ? 'a' : 'w' });
  let downloaded = startSize;
  const startedAt = Date.now();
  let lastEmit = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      downloaded += value.length;
      if (!out.write(Buffer.from(value))) await new Promise(r => out.once('drain', r));
      const now = Date.now();
      if (now - lastEmit > 300) {
        lastEmit = now;
        const elapsed = Math.max(1, (now - startedAt) / 1000);
        const speed = Math.round((downloaded - startSize) / elapsed);
        onProgress({
          downloadedBytes: downloaded,
          totalBytes: total,
          progress: total ? Math.min(99, Math.floor(downloaded * 100 / total)) : 0,
          speed,
          eta: speed ? Math.max(0, Math.round((total - downloaded) / speed)) : 0,
        });
      }
    }
    await new Promise((resolve, reject) => out.end(err => err ? reject(err) : resolve()));
  } catch (e) {
    try { out.destroy(); } catch (e2) {}
    throw e;
  }
  const st = fs.statSync(partPath);
  if (total > 0 && st.size < total * 0.999) throw new Error(`下载文件不完整 (${st.size}/${total})`);
  return partPath;
};

/**
 * @param {object} o
 * @param {QuarkClient} o.client
 * @param {string} o.fid
 * @param {string} o.dest 目标完整路径
 * @param {string} o.aria2cPath aria2c 可执行路径, 空则用 Node 兜底
 * @param {number} [o.connections]
 * @param {number} [o.expectedSize]
 * @param {AbortSignal} [o.signal]
 * @param {(p:object)=>void} o.onProgress
 */
export const downloadQuarkFile = async ({ client, fid, dest, aria2cPath, connections = 16, expectedSize = 0, signal, onProgress, allowSlow = false, mode = 'aria2' }) => {
  const dir = path.dirname(dest);
  fs.mkdirSync(dir, { recursive: true });
  const partName = path.basename(dest) + '.part';
  const { url, dlCookie } = await client.downloadUrl(fid);
  const realTotal = await probeRealSize(url, client.cookie, dlCookie);
  if (realTotal > 0) expectedSize = realTotal;
  let partPath;
  // 旧 .part 已接近完成时, 分段模式改为 aria2 慢速续传, 避免从 0 重下丢失已有进度
  let legacySize = 0;
  try { legacySize = fs.statSync(path.join(dir, partName)).size; } catch (e) { /* 无旧 part */ }
  const resumeLegacy = expectedSize > 0 && legacySize >= expectedSize * 0.9 && aria2cPath && fs.existsSync(aria2cPath);
  try {
    if (mode === 'chunked' && resumeLegacy) {
      console.log('[quark] legacy part', legacySize, '/', expectedSize, '→ aria2 slow resume');
      partPath = await runAria2({ aria2cPath, url, cookie: client.cookie, dlCookie, dir, partName, connections, expectedSize, signal, onProgress, allowSlow: true });
    } else if (mode === 'chunked') {
      partPath = await runChunkedFetch({ client, fid, url, cookie: client.cookie, dlCookie, dir, partName: partName + '.chunked', expectedSize, signal, onProgress });
    } else if (aria2cPath && fs.existsSync(aria2cPath)) {
      partPath = await runAria2({ aria2cPath, url, cookie: client.cookie, dlCookie, dir, partName, connections, expectedSize, signal, onProgress, allowSlow });
    } else {
      partPath = await runNodeStream({ url, cookie: client.cookie, dlCookie, dir, partName, expectedSize, signal, onProgress });
    }
  } catch (e) {
    // 下载器报错时, 若 .part 已达到直链真实大小, 视为已完成
    const p2 = path.join(dir, partName);
    let sz = 0;
    try { sz = fs.existsSync(p2) ? fs.statSync(p2).size : 0; } catch (e2) { /* 忽略 */ }
    if (expectedSize > 0 && sz >= expectedSize * 0.999) {
      partPath = p2;
    } else {
      // 不在此处降级单流, 交由外层状态机切换更快链路
      throw e;
    }
  }
  moveIntoPlace(partPath, dest);
  if (mode === 'chunked') {
    try { fs.unlinkSync(dest + '.part'); } catch (e) { /* 无旧 part */ }
    try { fs.unlinkSync(dest + '.part.aria2'); } catch (e) { /* 无控制文件 */ }
  }
  return dest;
};
