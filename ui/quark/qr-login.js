/**
 * 夸克扫码登录（服务端持有 token 并轮询, 前端只负责展示二维码和轮询状态）
 * 只走扫码, 不处理账号密码。
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch';
const HEADERS = {
  'User-Agent': UA,
  'Referer': 'https://pan.quark.cn/',
  'Origin': 'https://pan.quark.cn',
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9',
};

const jarToCookie = (jar) => Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join('; ');

const collect = (res, jar) => {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const raw of list) {
    const pair = String(raw).split(';')[0];
    const idx = pair.indexOf('=');
    if (idx > 0) jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
  }
};

const fetchJson = async (url, { timeoutMs = 20000 } = {}) => {
  const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(timeoutMs) });
  const text = await r.text();
  try { return JSON.parse(text); } catch (e) { return {}; }
};

const getToken = async () => {
  const qs = new URLSearchParams({ client_id: '532', v: '1.2', request_id: crypto.randomUUID() });
  const d = await fetchJson('https://uop.quark.cn/cas/ajax/getTokenForQrcodeLogin?' + qs);
  return (d.data && d.data.members && d.data.members.token) || '';
};

const buildQrUrl = (token) => {
  const biz = 'S:custom|OPT:SAREA@0|OPT:IMMERSIVE@1|OPT:BACK_BTN_STYLE@0';
  const qs = new URLSearchParams({
    token,
    client_id: '532',
    ssb: 'weblogin',
    uc_param_str: '',
    uc_biz_str: biz,
  });
  return 'https://su.quark.cn/4_eMHBJ?' + qs;
};

const exchangeTicket = async (ticket) => {
  const jar = new Map();
  let url = 'https://pan.quark.cn/account/info?st=' + encodeURIComponent(ticket) + '&lw=scan';
  for (let i = 0; i < 8; i++) {
    const headers = { ...HEADERS };
    if (jar.size > 0) headers.Cookie = jarToCookie(jar);
    const r = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(20000) });
    collect(r, jar);
    await r.arrayBuffer().catch(() => {});
    const loc = r.headers.get('location');
    if (r.status >= 300 && r.status < 400 && loc) {
      url = new URL(loc, url).toString();
      continue;
    }
    break;
  }
  if (!jar.has('__puus')) {
    const steps = [
      'https://pan.quark.cn/list',
      'https://drive-pc.quark.cn/1/clouddrive/file/sort?pr=ucpro&fr=pc&uc_param_str=&pdir_fid=0&_page=1&_size=50&_fetch_total=1&_sort=file_type:asc,updated_at:desc',
      'https://drive.quark.cn/1/clouddrive/member?pr=ucpro&fr=pc&uc_param_str=&fetch_subscribe=true',
    ];
    for (const step of steps) {
      if (jar.has('__puus')) break;
      try {
        const headers = { ...HEADERS };
        if (jar.size > 0) headers.Cookie = jarToCookie(jar);
        const r = await fetch(step, { headers, signal: AbortSignal.timeout(20000) });
        collect(r, jar);
        await r.arrayBuffer().catch(() => {});
      } catch (e) { /* 下一步 */ }
    }
  }
  return jarToCookie(jar);
};

const verifyCookie = async (cookie) => {
  try {
    const r = await fetch('https://pan.quark.cn/account/info?fr=pc&platform=pc', {
      headers: { ...HEADERS, Cookie: cookie },
      signal: AbortSignal.timeout(20000),
    });
    const d = await r.json();
    const nickname = ((d.data && d.data.nickname) || '').trim();
    return { ok: Boolean(nickname), nickname };
  } catch (e) {
    return { ok: false, nickname: '' };
  }
};

export class QrLoginManager {
  constructor({ saveCookie, ttlMs = 180000 } = {}) {
    this.saveCookie = saveCookie;
    this.ttlMs = ttlMs;
    this.sessions = new Map(); // token -> { createdAt, state, nickname, error }
  }

  _gc() {
    const now = Date.now();
    for (const [token, s] of this.sessions) {
      if (now - s.createdAt > this.ttlMs + 120000) this.sessions.delete(token);
    }
  }

  async start() {
    this._gc();
    const token = await getToken();
    if (!token) throw new Error('获取夸克登录 token 失败, 请检查网络');
    this.sessions.set(token, { createdAt: Date.now(), state: 'waiting', nickname: '' });
    return { token, qrUrl: buildQrUrl(token), expiresIn: Math.floor(this.ttlMs / 1000) };
  }

  async poll(token) {
    const s = this.sessions.get(token);
    if (!s) return { state: 'expired' };
    if (s.state === 'ok' || s.state === 'error') {
      return { state: s.state, nickname: s.nickname, error: s.error };
    }
    if (Date.now() - s.createdAt > this.ttlMs) {
      s.state = 'expired';
      return { state: 'expired' };
    }
    const qs = new URLSearchParams({ client_id: '532', v: '1.2', token, request_id: crypto.randomUUID() });
    let d = {};
    try {
      d = await fetchJson('https://uop.quark.cn/cas/ajax/getServiceTicketByQrcodeToken?' + qs);
    } catch (e) {
      return { state: s.state };
    }
    const ticket = d.data && d.data.members && d.data.members.service_ticket;
    if (!ticket) {
      // status/消息可用于区分"待扫码/已扫码待确认", 前端统一显示等待
      return { state: s.state };
    }
    s.state = 'exchanging';
    try {
      const cookie = await exchangeTicket(ticket);
      const v = await verifyCookie(cookie);
      if (!v.ok) {
        s.state = 'error';
        s.error = '登录确认失败, 请重新扫码';
        return { state: s.state, error: s.error };
      }
      await this.saveCookie(cookie, v.nickname);
      s.state = 'ok';
      s.nickname = v.nickname;
      return { state: 'ok', nickname: v.nickname };
    } catch (e) {
      s.state = 'error';
      s.error = e.message;
      return { state: 'error', error: e.message };
    }
  }
}
