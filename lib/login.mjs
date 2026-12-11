/**
 * login.mjs — 网易云登录态：账号信息 / 校验 / 手动导入 Cookie
 *
 * 这里**没有扫码登录**了。历史上的扫码链路（unikey → 本地编二维码 → 轮询 801/802/803）
 * 已整条删除：网易云对「第三方发起扫码登录」有 IP / 环境级风控（8821 安全环境风险 +
 * 行为验证码），共用出口 IP、挂代理、机房段都可能被判风险，这不是本工具的 bug，
 * 也无法靠改参数绕过。现在只有两条路：
 *   · Web 界面「用浏览器登录」——起一个独立小窗让用户在真浏览器里登录（lib/browser-login.mjs）
 *   · 手动导入 Cookie —— 用户从自己浏览器复制 MUSIC_U 粘进来（本文件的 importCookie）
 * 两条路最后都落到同一份本地凭证（lib/credential.mjs），匿名的搜索/匹配/写标签不受影响。
 */
import { DEFAULT_USER_AGENT, NETEASE_BASE } from './netease-api.mjs';
import { normalizeCookie, hasLoginToken, cookieValue } from './credential.mjs';

const LOGIN_UA = DEFAULT_USER_AGENT;

function loginHeaders(extra = {}) {
  return {
    'User-Agent': LOGIN_UA,
    Referer: `${NETEASE_BASE}/`,
    Origin: NETEASE_BASE,
    Accept: 'application/json, text/plain, */*',
    ...extra,
  };
}

/**
 * 用 cookie 换账号信息。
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
 * 为什么要有这条路：第三方发起的扫码登录受 IP / 环境级风控（8821），改不动也绕不开，
 * 所以那条链路已经从本工具里删掉了；而用户自己在浏览器 music.163.com 登录拿到的那份
 * MUSIC_U 是正牌凭证，直接用它我们的 API 调用完全正常。这是最稳定可控的登录方式。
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
