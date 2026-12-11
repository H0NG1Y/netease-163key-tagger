/**
 * login.mjs — 网易云扫码登录
 *
 * 流程（接口已实测，见文件末尾「实测记录」）：
 *   1. POST /api/login/qrcode/unikey?type=1        → { code:200, unikey }
 *   2. 把 http://music.163.com/login?codekey=<unikey>&chainId=<...> 编成二维码
 *   3. 轮询 /api/login/qrcode/client/login?type=1&key=<unikey>
 *        code 800  二维码不存在或已过期
 *        code 801  等待扫码
 *        code 802  已扫码，等待手机端确认
 *        code 803  登录成功，响应头 Set-Cookie 里带 MUSIC_U
 *        code 8821 风控拦截（安全环境风险，要过行为验证码）—— 详见 BLOCKED_CODES
 *   4. 拿 MUSIC_U 去 /api/nuser/account/get 换昵称 / 头像
 *
 * 关于 8821：网易云对第三方发起扫码登录有 IP / 环境级风控。我们没做任何奇怪的事，
 * 但共用出口 IP、挂着代理 / 加速器、机房段都可能被判定为有风险。这不是本工具的 bug，
 * 也无法靠改参数绕过（社区已验证 type=3 新接口同样被 IP 级风控拦），
 * 所以遇到它就明确告诉用户，并引导走「手动导入 Cookie」这条路（见 lib/credential.mjs）。
 *
 * 注意：网易云的二维码图片接口（/api/login/qrcode/client/getqrcode）已经下线，
 * 现在固定返回 {"code":404,"message":"接口未找到！"}，所以二维码必须本地生成
 * （见 lib/qrcode.mjs）。
 */
import { DEFAULT_USER_AGENT, NETEASE_BASE } from './netease-api.mjs';
import { toSvg, toTerminal } from './qrcode.mjs';
import { normalizeCookie, hasLoginToken, cookieValue } from './credential.mjs';

/** 轮询状态码 → 语义 */
export const QR_STATUS = Object.freeze({
  800: 'expired',
  801: 'waiting',
  802: 'scanned',
  803: 'confirmed',
  8821: 'blocked',
  '-462': 'blocked',
  8810: 'blocked',
  400: 'blocked',
});

/**
 * 风控拦截码 → 用户能看懂的原因。
 * 8821 是实测遇到的（「安全环境风险」+ 行为验证码）；
 * -462 / 8810 / 400 是社区同源问题里出现过的等价拦截码，一并归类，别再落到 unknown 里傻等。
 */
export const BLOCKED_CODES = Object.freeze({
  8821: '当前网络环境被网易云判定为有风险',
  '-462': '请求被网易云风控拦截',
  8810: '请求被网易云风控拦截',
  400: '请求被网易云风控拦截',
});

/** 判断一次轮询是不是「风控拦截」而非正常流程 */
export function isBlocked(rec) {
  return !!rec && rec.status === 'blocked';
}

const LOGIN_UA = DEFAULT_USER_AGENT;

/**
 * 生成 chainId。网易云 2024 年后加的防爬参数，格式是
 *   v1_<sDeviceId>_web_login_<毫秒时间戳>
 * sDeviceId 是 52 位大写十六进制。我们没登录取不到服务端发的那个，
 * 自己造一个就行——实测带不带它都能拿到 unikey 并轮询。
 */
export function makeChainId(now = Date.now(), deviceId = null) {
  const HEX = '0123456789ABCDEF';
  let dev = deviceId;
  if (!dev) {
    const bytes = new Uint8Array(52);
    if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
    else for (let i = 0; i < 52; i++) bytes[i] = Math.floor(Math.random() * 256);
    dev = Array.from(bytes, (b) => HEX[b % 16]).join('');
  }
  return `v1_${dev}_web_login_${now}`;
}

/** 二维码里要编的内容 */
export function qrContent(unikey, chainId) {
  return `${NETEASE_BASE}/login?codekey=${unikey}&chainId=${chainId}`;
}

function loginHeaders(extra = {}) {
  return {
    'User-Agent': LOGIN_UA,
    Referer: `${NETEASE_BASE}/`,
    Origin: NETEASE_BASE,
    Accept: 'application/json, text/plain, */*',
    ...extra,
  };
}

/** 从 fetch 的响应头里把所有 Set-Cookie 抠出来（Node 的 Headers 支持 getSetCookie） */
function setCookiesOf(res) {
  if (typeof res.headers.getSetCookie === 'function') return res.headers.getSetCookie();
  const raw = res.headers.get('set-cookie');
  if (!raw) return [];
  // 没有 getSetCookie 的老 Node：按 ", " 粗切（cookie 值里不会有 ", "）
  return raw.split(/,(?=\s*[A-Za-z0-9_.-]+=)/).map((s) => s.trim());
}

/**
 * 第 1 步：拿 unikey。
 * @returns {Promise<{unikey:string, chainId:string, url:string}>}
 */
export async function createLoginSession({ timeoutMs = 15000, chainId = null } = {}) {
  const url = `${NETEASE_BASE}/api/login/qrcode/unikey?type=1`;
  const res = await fetch(url, {
    method: 'POST',
    headers: loginHeaders(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`取 unikey 失败：响应不是 JSON（HTTP ${res.status}）${text.slice(0, 120)}`);
  }
  if (json.code !== 200 || !json.unikey) {
    throw new Error(`取 unikey 失败：code=${json.code} ${json.message || ''}`.trim());
  }
  const cid = chainId || makeChainId();
  return { unikey: json.unikey, chainId: cid, url: qrContent(json.unikey, cid) };
}

/**
 * 第 3 步的一次轮询。
 * @returns {Promise<{status:'waiting'|'scanned'|'confirmed'|'expired', code:number, cookie:string, raw:object}>}
 */
export async function checkLogin(unikey, { timeoutMs = 15000 } = {}) {
  const url = `${NETEASE_BASE}/api/login/qrcode/client/login?type=1&key=${encodeURIComponent(unikey)}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: loginHeaders(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`轮询登录状态失败：响应不是 JSON（HTTP ${res.status}）${text.slice(0, 120)}`);
  }
  const code = typeof json.code === 'number' ? json.code : 0;
  const status = QR_STATUS[code] || 'unknown';
  // 803 时登录态在 Set-Cookie 里；有些边缘节点会把它塞进 json.cookie
  const fromHeader = normalizeCookie(setCookiesOf(res));
  const fromBody = normalizeCookie(json.cookie || '');
  const cookie = hasLoginToken(fromHeader) ? fromHeader : hasLoginToken(fromBody) ? fromBody : '';

  // [DIAG-LOGIN] 临时诊断：定位「手机点确认后一直卡在 802」。撤除时删掉整个 if 块即可。
  // 只在 NETEASE_DIAG_LOGIN=1 时输出；Set-Cookie 的值一律打码成 <len:N>，绝不打印 MUSIC_U 本体。
  if (process.env.NETEASE_DIAG_LOGIN === '1') {
    const ck =
      setCookiesOf(res)
        .map((s) => {
          const kv = s.split(';')[0];
          const i = kv.indexOf('=');
          return i < 0 ? kv : `${kv.slice(0, i)}=<len:${kv.length - i - 1}>`;
        })
        .join(' | ') || '(none)';
    console.log(
      `[DIAG-LOGIN] code=${code} status=${status} message=${json.msg || json.message || ''} ` +
        `setCookie=[${ck}] hasToken=${hasLoginToken(fromHeader) ? 'header' : hasLoginToken(fromBody) ? 'body' : 'NONE'}`,
    );
  }
  return {
    status,
    code,
    cookie,
    raw: json,
    // 风控拦截时网易云会带这两样东西；正常流程里是空串，前端按需展示
    message: json.message || json.msg || '',
    redirectUrl: json.redirectUrl || '',
    captchaId: json.captchaId || '',
  };
}

/**
 * 第 4 步：用 cookie 换账号信息。
 * 未登录 / 失效时接口返回 { code:200, account:null, profile:null }（实测），
 * 所以不能只看 code，必须看 account 有没有值。
 * @returns {Promise<{ok:boolean, nickname:string, userId:number|null, avatarUrl:string, raw:object}>}
 */
export async function fetchAccount(cookieStr, { timeoutMs = 15000 } = {}) {
  const url = `${NETEASE_BASE}/api/nuser/account/get`;
  const res = await fetch(url, {
    method: 'GET',
    headers: loginHeaders(cookieStr ? { Cookie: cookieStr } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, nickname: '', userId: null, avatarUrl: '', raw: { error: 'not json', text: text.slice(0, 120) } };
  }
  const acc = json.account;
  const prof = json.profile;
  if (!acc && !prof) return { ok: false, nickname: '', userId: null, avatarUrl: '', raw: json };
  return {
    ok: true,
    nickname: prof?.nickname || acc?.userName || '',
    userId: acc?.id ?? prof?.userId ?? null,
    avatarUrl: prof?.avatarUrl || '',
    raw: json,
  };
}

/**
 * 完整扫码登录流程：取 key → 轮询直到 803 / 过期 / 超时。
 * onEvent 用于把状态推给 Web 前端或打印到终端。
 *
 * @param {{timeoutMs?:number, intervalMs?:number, onEvent?:(e:object)=>void, signal?:AbortSignal}} opts
 * @returns {Promise<{ok:boolean, cookie?:string, unikey?:string, url?:string, reason?:string, account?:object}>}
 */
export async function loginByQrcode(opts = {}) {
  const { timeoutMs = 180000, intervalMs = 2000, onEvent = () => {}, signal = null } = opts;

  const session = await createLoginSession({ timeoutMs: Math.min(timeoutMs, 15000) });
  onEvent({ type: 'qrcode', ...session, svg: toSvg(session.url), ascii: toTerminal(session.url) });

  const deadline = Date.now() + timeoutMs;
  let lastStatus = '';

  while (Date.now() < deadline) {
    if (signal?.aborted) return { ok: false, reason: 'cancelled', unikey: session.unikey, url: session.url };

    let r;
    try {
      r = await checkLogin(session.unikey, { timeoutMs: 15000 });
    } catch (e) {
      // 单次轮询的网络抖动不该终结整个登录
      onEvent({ type: 'poll-error', message: e.message });
      await sleep(intervalMs);
      continue;
    }

    if (r.status !== lastStatus) {
      lastStatus = r.status;
      onEvent({
        type: 'status',
        status: r.status,
        code: r.code,
        message: r.message,
        redirectUrl: r.redirectUrl,
        captchaId: r.captchaId,
      });
    }

    if (r.status === 'expired') {
      return { ok: false, reason: 'expired', unikey: session.unikey, url: session.url };
    }
    // 风控拦截：继续轮询只会一直拿到同一个码，直接失败退出，别让用户干等 3 分钟
    if (r.status === 'blocked') {
      return {
        ok: false,
        reason: 'blocked',
        unikey: session.unikey,
        url: session.url,
        code: r.code,
        message: r.message,
        redirectUrl: r.redirectUrl,
        captchaId: r.captchaId,
        detail: BLOCKED_CODES[r.code] || '被网易云风控拦截',
      };
    }
    if (r.status === 'confirmed') {
      if (!hasLoginToken(r.cookie)) {
        return {
          ok: false,
          reason: 'no-cookie',
          unikey: session.unikey,
          url: session.url,
          detail: '收到 803 但响应里没有 MUSIC_U',
        };
      }
      const account = await fetchAccount(r.cookie);
      onEvent({ type: 'account', account });
      return { ok: true, cookie: r.cookie, unikey: session.unikey, url: session.url, account };
    }

    await sleep(intervalMs);
  }

  return { ok: false, reason: 'timeout', unikey: session.unikey, url: session.url };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 校验一个 cookie 是否仍然有效。
 * 返回 { valid, nickname, userId, avatarUrl, reason }
 */
export async function verifyCookie(cookieStr, { timeoutMs = 12000 } = {}) {
  if (!hasLoginToken(cookieStr)) {
    return { valid: false, nickname: '', userId: null, avatarUrl: '', reason: '没有 MUSIC_U' };
  }
  try {
    const acc = await fetchAccount(cookieStr, { timeoutMs });
    if (!acc.ok) {
      return { valid: false, nickname: '', userId: null, avatarUrl: '', reason: '登录态已失效' };
    }
    return { valid: true, nickname: acc.nickname, userId: acc.userId, avatarUrl: acc.avatarUrl, reason: '' };
  } catch (e) {
    return { valid: false, nickname: '', userId: null, avatarUrl: '', reason: `校验失败：${e.message}` };
  }
}

/** 便捷：从 cookie 串里取 userId（部分接口不需要） */
export function userIdOf(cookieStr) {
  return cookieValue(cookieStr, 'MUSIC_U') ? cookieValue(cookieStr, '__csrf') : '';
}

/**
 * 手动导入 Cookie：用户从浏览器里复制来的串 → 规整 → 联网校验 → 给调用方落盘。
 *
 * 为什么要有这条路：扫码接口受 IP / 环境级风控（8821），改不动也绕不开；
 * 而用户自己在浏览器 music.163.com 登录拿到的那份 MUSIC_U 是正牌凭证，
 * 直接用它我们的 API 调用完全正常。这是唯一稳定可控的登录方式。
 *
 * @param {string} rawCookie 用户粘贴的原始串，可以只是 `MUSIC_U=xxx`，也可以是完整 Cookie
 * @returns {Promise<{ok:boolean, cookie?:string, account?:object, reason?:string, needsLoginToken?:boolean}>}
 */
export async function importCookie(rawCookie, { timeoutMs = 15000 } = {}) {
  const raw = String(rawCookie || '').trim();
  if (!raw) return { ok: false, reason: '没有粘贴任何内容' };

  // 用户常把整行 `Cookie: MUSIC_U=...` 或带引号的东西一起复制进来，先剥掉
  const cleaned = raw
    .replace(/^\s*cookie\s*:\s*/i, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .trim();

  const cookie = normalizeCookie(cleaned);
  if (!hasLoginToken(cookie)) {
    return {
      ok: false,
      needsLoginToken: true,
      reason: '这段内容里没有 MUSIC_U。请确认复制的是 music.163.com 的 Cookie，而不是别的网站。',
    };
  }

  const v = await verifyCookie(cookie, { timeoutMs });
  if (!v.valid) {
    return { ok: false, cookie, reason: v.reason || '登录态校验未通过' };
  }
  return {
    ok: true,
    cookie,
    account: { nickname: v.nickname, userId: v.userId, avatarUrl: v.avatarUrl },
    reason: '',
  };
}
