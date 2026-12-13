/**
 * 夸克网盘 API 客户端（零依赖，Node 20+ fetch）
 * 接口参考 quark-auto-save / quark-tracker 的公开实现。
 * 注意: cookie 是登录凭据, 禁止打印到日志或返回给前端。
 */

export const QUARK_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/3.14.2 Chrome/112.0.5615.165 Electron/24.1.3.8 Safari/537.36 Channel/pckk_other_ch';
const BASE_URL = 'https://drive-pc.quark.cn';
const BASE_URL_APP = 'https://drive-m.quark.cn';

const MOBILE_PARAMS = {
  device_model: 'M2011K2C',
  entry: 'default_clouddrive',
  _t_group: '0%3A_s_vp%3A1',
  dmn: 'Mi%2B11',
  fr: 'android',
  pf: '3300',
  bi: '35937',
  ve: '7.4.5.680',
  ss: '411x875',
  mi: 'M2011K2C',
  nt: '5',
  nw: '0',
  kt: '4',
  pr: 'ucpro',
  sv: 'release',
  dt: 'phone',
  data_from: 'ucapi',
  app: 'clouddrive',
  kkkk: '1',
};

export class QuarkApiError extends Error {
  constructor(message, code = -1, status = 0) {
    super(message);
    this.name = 'QuarkApiError';
    this.code = code;
    this.status = status;
  }
}

export const parseShareUrl = (input) => {
  if (!input || typeof input !== 'string') throw new QuarkApiError('分享链接为空');
  let u;
  try { u = new URL(input.trim()); } catch (e) { throw new QuarkApiError('无效的分享链接'); }
  if (!/(^|\.)quark\.cn$/i.test(u.hostname)) throw new QuarkApiError('仅支持 pan.quark.cn 分享链接');
  const m = u.pathname.match(/^\/s\/([A-Za-z0-9]+)/);
  if (!m) throw new QuarkApiError('链接格式应为 https://pan.quark.cn/s/<id>');
  const passcode = u.searchParams.get('pwd') || u.searchParams.get('passcode') || '';
  let fid = '';
  const fm = (u.hash || '').match(/\/list\/share\/([A-Za-z0-9]+)/);
  if (fm) fid = fm[1];
  const normalized = 'https://pan.quark.cn/s/' + m[1] + (passcode ? '?pwd=' + encodeURIComponent(passcode) : '');
  return { pwdId: m[1], passcode, fid, url: normalized };
};

export const VIDEO_EXTS = ['mkv', 'mp4', 'avi', 'mov', 'm4v', 'ts', 'webm', 'flv', 'wmv'];
export const isVideoFile = (name) => {
  const ext = String(name || '').toLowerCase().split('.').pop();
  return VIDEO_EXTS.includes(ext);
};

// 网盘重名文件会变成 "xxx (1).mp4", 去重比较时归一化
export const normalizeDedupeName = (name) => String(name || '').replace(/\s+\(\d+\)(\.[^.]+)$/, '$1');

const parseMparam = (cookie) => {
  const get = (k) => {
    const m = String(cookie || '').match(new RegExp('(?<!\\w)' + k + '=([a-zA-Z0-9%+/=]+)[;&]?'));
    return m ? m[1].replace(/%25/g, '%') : '';
  };
  const kps = get('kps'), sign = get('sign'), vcode = get('vcode');
  return (kps && sign && vcode) ? { kps, sign, vcode } : null;
};

const firstUnix = (ts) => {
  const n = Number(ts || 0);
  if (!n) return 0;
  return n > 1e12 ? Math.floor(n / 1000) : n;
};

export class QuarkClient {
  constructor(cookie, { timeoutMs = 20000 } = {}) {
    this.cookie = String(cookie || '').trim();
    if (!this.cookie) throw new QuarkApiError('未登录夸克（缺少 Cookie）');
    this.timeoutMs = timeoutMs;
    this.mparam = parseMparam(this.cookie);
  }

  async _request(method, pathOrUrl, { query = {}, body, timeoutMs } = {}) {
    let url = /^https?:\/\//.test(pathOrUrl) ? pathOrUrl : BASE_URL + pathOrUrl;
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) q.set(k, String(v));
    }
    const headers = { 'user-agent': QUARK_UA, 'content-type': 'application/json' };
    if (this.mparam && url.includes('/share/') && url.startsWith(BASE_URL)) {
      url = url.replace(BASE_URL, BASE_URL_APP);
      for (const [k, v] of Object.entries(MOBILE_PARAMS)) q.set(k, v);
      q.set('kps', this.mparam.kps);
      q.set('sign', this.mparam.sign);
      q.set('vcode', this.mparam.vcode);
    } else {
      headers.cookie = this.cookie;
    }
    const qs = q.toString();
    if (qs) url += (url.includes('?') ? '&' : '?') + qs;
    const signal = AbortSignal.timeout(timeoutMs || this.timeoutMs);
    let res;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
    } catch (e) {
      throw new QuarkApiError('夸克 API 请求失败: ' + (e.name === 'TimeoutError' ? '超时' : e.message));
    }
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch (e) {
      throw new QuarkApiError('夸克 API 返回非 JSON (HTTP ' + res.status + ')', -1, res.status);
    }
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    if (data && typeof data.code === 'number' && data.code !== 0) {
      const msg = data.message || data.msg || ('code ' + data.code);
      throw new QuarkApiError(msg, data.code, res.status);
    }
    return { data, res, setCookies };
  }

  async _json(method, path, opts) {
    const { data } = await this._request(method, path, opts);
    return data;
  }

  async accountInfo() {
    const d = await this._json('GET', 'https://pan.quark.cn/account/info', { query: { fr: 'pc', platform: 'pc' } });
    if (!d.data) throw new QuarkApiError('Cookie 无效或已过期');
    return d.data;
  }

  async getFids(paths) {
    const out = [];
    const list = (paths || []).slice();
    while (list.length > 0) {
      const d = await this._json('POST', '/1/clouddrive/file/info/path_list', {
        query: { pr: 'ucpro', fr: 'pc' },
        body: { file_path: list.splice(0, 50), namespace: '0' },
      });
      if (Array.isArray(d.data)) out.push(...d.data);
    }
    return out;
  }

  async ensureDir(dirPath) {
    const p = String(dirPath || '').replace(/\/+$/, '');
    if (!p || p === '/') return '0';
    const found = await this.getFids([p]);
    if (found && found[0] && found[0].fid) return found[0].fid;
    const d = await this._json('POST', '/1/clouddrive/file', {
      query: { pr: 'ucpro', fr: 'pc', uc_param_str: '' },
      body: { pdir_fid: '0', file_name: '', dir_path: p, dir_init_lock: false },
    });
    if (!d.data || !d.data.fid) throw new QuarkApiError('创建云盘目录失败: ' + p);
    return d.data.fid;
  }

  async lsDir(pdirFid) {
    const out = [];
    for (let page = 1; page < 200; page++) {
      const d = await this._json('GET', '/1/clouddrive/file/sort', {
        query: {
          pr: 'ucpro', fr: 'pc', uc_param_str: '',
          pdir_fid: String(pdirFid), _page: page, _size: 50,
          _fetch_total: 1, _fetch_sub_dirs: 0,
          _sort: 'file_type:asc,updated_at:desc',
          fetch_all_file: 1, fetch_risk_file_name: 1,
        },
      });
      const arr = (d.data && d.data.list) || [];
      out.push(...arr);
      const total = (d.metadata && d.metadata._total) || 0;
      if (arr.length === 0 || out.length >= total) break;
    }
    return out;
  }

  async shareToken(pwdId, passcode = '') {
    const d = await this._json('POST', '/1/clouddrive/share/sharepage/token', {
      query: { pr: 'ucpro', fr: 'pc' },
      body: { pwd_id: pwdId, passcode },
    });
    if (!d.data || !d.data.stoken) throw new QuarkApiError('获取分享令牌失败（分享可能已失效）');
    return d.data.stoken;
  }

  async shareDetail(pwdId, stoken, pdirFid = '0') {
    const out = [];
    let shareTitle = '';
    for (let page = 1; page < 200; page++) {
      const d = await this._json('GET', '/1/clouddrive/share/sharepage/detail', {
        query: {
          pr: 'ucpro', fr: 'pc',
          pwd_id: pwdId, stoken,
          pdir_fid: String(pdirFid),
          force: 0, _page: page, _size: 50,
          _fetch_banner: 0, _fetch_share: 1, _fetch_total: 1,
          _sort: 'file_type:asc,updated_at:desc', ver: 2,
          fetch_share_full_path: 0,
        },
      });
      if (!shareTitle && d.data && d.data.share && d.data.share.title) {
        shareTitle = d.data.share.title;
      }
      const arr = (d.data && d.data.list) || [];
      out.push(...arr);
      const total = (d.metadata && d.metadata._total) || 0;
      if (arr.length === 0 || out.length >= total) break;
    }
    return { list: out, title: shareTitle };
  }

  async saveShare({ pwdId, stoken, fidList, tokenList, toPdirFid }) {
    const d = await this._json('POST', '/1/clouddrive/share/sharepage/save', {
      query: {
        pr: 'ucpro', fr: 'pc', uc_param_str: '', app: 'clouddrive',
        __dt: Math.floor(1000 + Math.random() * 4000),
        __t: Date.now(),
      },
      body: {
        fid_list: fidList,
        fid_token_list: tokenList,
        to_pdir_fid: String(toPdirFid),
        pwd_id: pwdId,
        stoken,
        pdir_fid: '0',
        scene: 'link',
      },
    });
    if (!d.data || !d.data.task_id) throw new QuarkApiError('转存请求失败');
    return d.data.task_id;
  }

  async waitTask(taskId, { timeoutMs = 180000 } = {}) {
    const start = Date.now();
    for (;;) {
      const d = await this._json('GET', '/1/clouddrive/task', {
        query: {
          pr: 'ucpro', fr: 'pc', uc_param_str: '',
          task_id: taskId, retry_index: 0,
          __dt: Math.floor(1000 + Math.random() * 4000),
          __t: Date.now(),
        },
      });
      const st = d.data && d.data.status;
      if (st === 2) return d.data;
      if (st === 3 || st === 4) throw new QuarkApiError('转存任务失败: ' + ((d.data && d.data.task_title) || taskId));
      if (Date.now() - start > timeoutMs) throw new QuarkApiError('转存任务超时');
      await new Promise(r => setTimeout(r, 600));
    }
  }

  async capacity() {
    const d = await this._json('GET', '/1/clouddrive/member', {
      query: { pr: 'ucpro', fr: 'pc', uc_param_str: '', fetch_subscribe: 'true' },
    });
    const m = d.data || {};
    const total = Number(m.total_capacity) || 0;
    const used = Number(m.use_capacity) || 0;
    return { total, used, free: Math.max(0, total - used) };
  }

  // 删除账号内文件并彻底清理回收站记录(真正释放容量); 只用于清理本应用转存的副本
  async deleteFiles(fids, { purgeRecycle = true } = {}) {
    const d = await this._json('POST', '/1/clouddrive/file/delete', {
      query: { pr: 'ucpro', fr: 'pc', uc_param_str: '' },
      body: { action_type: 2, filelist: fids, exclude_fids: [] },
    });
    const taskId = d.data && d.data.task_id;
    if (taskId) {
      try { await this.waitTask(taskId, { timeoutMs: 30000 }); } catch (e) { /* 删除已提交, 等待超时不阻塞任务 */ }
    }
    let purged = false;
    if (purgeRecycle) {
      try {
        await new Promise(r => setTimeout(r, 1000));
        const want = new Set(fids.map(String));
        const rl = await this._json('GET', '/1/clouddrive/file/recycle/list', {
          query: { _page: 1, _size: 100, pr: 'ucpro', fr: 'pc', uc_param_str: '' },
        });
        const recs = (rl.data && rl.data.list) || [];
        const ids = recs.filter(it => want.has(String(it.fid))).map(it => it.record_id).filter(Boolean);
        if (ids.length > 0) {
          await this._json('POST', '/1/clouddrive/file/recycle/remove', {
            query: { uc_param_str: '', fr: 'pc', pr: 'ucpro' },
            body: { select_mode: 2, record_list: ids },
          });
          purged = true;
        }
      } catch (e) {
        // 回收站清理失败: 容量可能暂未释放, 不影响下载结果
      }
    }
    return { purged };
  }

  // 返回 { url, dlCookie } — 直链需要临时 __puus cookie, 否则 403
  async downloadUrl(fid) {
    const { data, setCookies } = await this._request('POST', '/1/clouddrive/file/download', {
      query: { pr: 'ucpro', fr: 'pc', uc_param_str: '' },
      body: { fids: [String(fid)] },
    });
    const item = data.data && data.data[0];
    if (!item || !item.download_url) throw new QuarkApiError('获取下载直链失败');
    const dlCookie = (setCookies || [])
      .map(s => String(s).split(';')[0])
      .filter(s => s.includes('='))
      .join('; ');
    return { url: item.download_url, dlCookie };
  }
}

// 递归遍历分享目录, 返回视频文件 (含 share_fid_token)
export const walkShareVideos = async (client, pwdId, stoken, rootFid = '0', { maxFiles = 5000, maxDirs = 500 } = {}) => {
  const files = [];
  const queue = [{ fid: rootFid, prefix: '' }];
  let dirs = 0;
  while (queue.length > 0 && files.length < maxFiles && dirs < maxDirs) {
    const cur = queue.shift();
    dirs++;
    const { list } = await client.shareDetail(pwdId, stoken, cur.fid);
    for (const it of list) {
      const rel = cur.prefix ? cur.prefix + '/' + it.file_name : it.file_name;
      if (it.dir) {
        queue.push({ fid: it.fid, prefix: rel });
      } else if (isVideoFile(it.file_name)) {
        files.push({
          fid: it.fid,
          shareFidToken: it.share_fid_token,
          name: it.file_name,
          relPath: rel,
          size: Number(it.size) || 0,
          updatedAt: firstUnix(it.updated_at),
        });
      }
    }
  }
  return files;
};

// 递归遍历账号目录, 返回视频文件
export const walkAccountVideos = async (client, rootFid, { maxFiles = 5000, maxDirs = 500 } = {}) => {
  const files = [];
  const queue = [{ fid: rootFid, prefix: '' }];
  let dirs = 0;
  while (queue.length > 0 && files.length < maxFiles && dirs < maxDirs) {
    const cur = queue.shift();
    dirs++;
    const list = await client.lsDir(cur.fid);
    for (const it of list) {
      const rel = cur.prefix ? cur.prefix + '/' + it.file_name : it.file_name;
      if (it.dir) {
        queue.push({ fid: it.fid, prefix: rel });
      } else if (isVideoFile(it.file_name)) {
        files.push({
          fid: it.fid,
          name: it.file_name,
          relPath: rel,
          size: Number(it.size) || 0,
          updatedAt: firstUnix(it.updated_at),
        });
      }
    }
  }
  return files;
};
