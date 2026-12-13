/**
 * 从 GitHub 更新应用代码 (仅更新 ui/, 保留 ui/bin 下的 yt-dlp 二进制)
 * 仓库：jun23100/fnDown (public)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const GITHUB_REPO = 'jun23100/fnDown';
const RAW_PKG = `https://raw.githubusercontent.com/${GITHUB_REPO}/master/package.json`;
const TARBALL = `https://codeload.github.com/${GITHUB_REPO}/tar.gz/refs/heads/master`;


// 自更新时同步 fnOS manifest 版本号, 让应用中心显示与实际一致
const syncManifestVersion = (appDir, version) => {
  const candidates = [
    path.join(appDir, 'manifest'),
    path.join(appDir, '..', 'manifest'),
    path.join(path.dirname(appDir), 'manifest'),
    '/var/apps/fndown/manifest',
    '/var/apps/fndown/target/manifest',
    '/var/apps/fndown/current/manifest',
    '/vol1/@appcenter/fndown/manifest',
    '/vol1/@appcenter/fndown/target/manifest',
  ];
  for (const f of candidates) {
    try {
      if (!fs.existsSync(f)) continue;
      const t = fs.readFileSync(f, 'utf8');
      const n = t.replace(/^version\s*=\s*.*$/m, 'version               = ' + version);
      if (n !== t) fs.writeFileSync(f, n);
      return f;
    } catch (e) { /* 尝试下一个位置 */ }
  }
  return '';
};

const cmpVersion = (a, b) => {
  const pa = String(a || '0').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '0').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
};

export const checkUpdate = async (currentVersion, { timeoutMs = 15000 } = {}) => {
  const res = await fetch(RAW_PKG + '?t=' + Date.now(), { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'fnDown-updater' } });
  if (!res.ok) throw new Error('GitHub 返回 HTTP ' + res.status);
  const pkg = await res.json();
  const latest = String(pkg.version || '');
  if (!latest) throw new Error('无法读取远程版本号');
  const updateAvailable = cmpVersion(latest, currentVersion) > 0;
  return {
    current: currentVersion,
    latest,
    updateAvailable,
    repo: GITHUB_REPO,
    tarball: TARBALL,
  };
};

const runTar = (args, cwd) => new Promise((resolve, reject) => {
  const p = spawn('tar', args, { stdio: ['ignore', 'pipe', 'pipe'], cwd });
  let err = '';
  p.stderr.on('data', c => { err += c.toString('utf8'); });
  p.on('error', reject);
  p.on('close', code => code === 0 ? resolve() : reject(new Error('tar 解包失败: ' + err.slice(-200))));
});

const copyTree = (src, dest, { skipNames = [] } = {}) => {
  fs.mkdirSync(dest, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (skipNames.includes(ent.name)) continue;
    const s = path.join(src, ent.name);
    const d = path.join(dest, ent.name);
    if (ent.isDirectory()) copyTree(s, d, { skipNames });
    else if (ent.isFile()) fs.copyFileSync(s, d);
  }
};

/**
 * 下载并应用更新。返回 { version }
 * 只覆盖 ui/ (跳过 ui/bin)，旧代码备份在 ui.bak-<version>-<ts>
 */
// 解包并应用一个本地/已下载的源码 tgz (tar.gz)
export const applyTarball = async ({ tgzPath, appDir, currentVersion, log = () => {} }) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fndown-apply-'));
  try {
    fs.copyFileSync(tgzPath, path.join(tmp, 'src.tgz'));
    // 先校验条目路径, 防路径穿越
    const entries = await new Promise((resolve, reject) => {
      const cp = spawn('tar', ['-tzf', 'src.tgz'], { cwd: tmp, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      cp.stdout.on('data', c => { out += c.toString('utf8'); });
      cp.stderr.on('data', c => { err += c.toString('utf8'); });
      cp.on('error', reject);
      cp.on('close', code => code === 0 ? resolve(out.split(/\r?\n/).filter(Boolean)) : reject(new Error('tar 列表失败: ' + err.slice(-200))));
    });
    for (const ent of entries) {
      if (ent.startsWith('/') || ent.split('/').includes('..')) throw new Error('更新包含非法路径: ' + ent);
    }
    log('[update] extracting');
    await runTar(['-xzf', 'src.tgz', '-C', '.'], tmp);
    const dirs = fs.readdirSync(tmp).filter(n => {
      try { return fs.statSync(path.join(tmp, n)).isDirectory(); } catch (e) { return false; }
    });
    const rootName = dirs.find(n => fs.existsSync(path.join(tmp, n, 'package.json')) && fs.existsSync(path.join(tmp, n, 'ui')));
    if (!rootName) throw new Error('更新包结构异常');

    const srcPkg = JSON.parse(fs.readFileSync(path.join(tmp, rootName, 'package.json'), 'utf8'));
    const newVersion = String(srcPkg.version || '');
    if (!newVersion) throw new Error('更新包版本号无效');
    if (cmpVersion(newVersion, currentVersion) < 0) throw new Error(`包版本 ${newVersion} 低于当前 ${currentVersion}`);
    if (srcPkg.name !== 'fndown') throw new Error('更新包 appname 不匹配: ' + srcPkg.name);

    const srcUi = path.join(tmp, rootName, 'ui');
    if (!fs.existsSync(srcUi)) throw new Error('更新包缺少 ui 目录');

    const destUi = path.join(appDir, 'ui');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = path.join(appDir, `ui.bak-${currentVersion}-${stamp}`);
    log('[update] backup to ' + backup);
    copyTree(destUi, backup, { skipNames: ['bin'] });

    log('[update] applying ui files');
    copyTree(srcUi, destUi, { skipNames: ['bin'] });

    const manifestPath = syncManifestVersion(appDir, newVersion);
    fs.writeFileSync(path.join(appDir, '.update-info.json'),
      JSON.stringify({ version: newVersion, source: 'tarball', appliedAt: Date.now(), manifest: manifestPath }, null, 2));

    for (const n of fs.readdirSync(appDir)) {
      if (n.startsWith('ui.bak-') && path.join(appDir, n) !== backup) {
        try { fs.rmSync(path.join(appDir, n), { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
      }
    }
    return { version: newVersion, manifest: manifestPath };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }
};

export const applyUpdate = async ({ appDir, currentVersion, log = () => {} }) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fndown-update-'));
  try {
    log('[update] downloading tarball');
    const sources = [
      TARBALL,
      `https://github.com/${GITHUB_REPO}/archive/refs/heads/master.tar.gz`,
      `https://api.github.com/repos/${GITHUB_REPO}/tarball/master`,
    ];
    let buf = null;
    let lastErr = null;
    for (let i = 0; i < sources.length && !buf; i++) {
      for (let attempt = 0; attempt < 2 && !buf; attempt++) {
        try {
          const res = await fetch(sources[i] + (sources[i].includes('?') ? '&' : '?') + 't=' + Date.now(),
            { cache: 'no-store', signal: AbortSignal.timeout(300000), headers: { 'user-agent': 'fnDown-updater' } });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const b = Buffer.from(await res.arrayBuffer());
          if (b.length < 1024) throw new Error('包过小');
          buf = b;
        } catch (e) { lastErr = e; log('[update] source', i + 1, 'attempt', attempt + 1, 'failed:', e.message); }
      }
    }
    if (!buf) throw new Error('下载更新包失败: ' + (lastErr && lastErr.message));
    const tgz = path.join(tmp, 'src.tgz');
    fs.writeFileSync(tgz, buf);
    return await applyTarball({ tgzPath: tgz, appDir, currentVersion, log });
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }
};
