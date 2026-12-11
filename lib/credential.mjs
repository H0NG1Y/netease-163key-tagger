/**
 * credential.mjs — 网易云登录凭证（Cookie）的本地存储
 *
 * 安全口径（Issue #1 定死的，别再改）：
 *   · 明文存，不做弱加密——弱加密只会给人虚假的安全感，还挡不住能读文件的人；
 *   · 靠收紧文件权限来保护：Windows 上把 ACL 收到「仅当前用户」；
 *   · README 里醒目警告，让用户知道这是个能登录他网易云账号的凭据。
 *
 * 落盘位置：<DATA>/cookie.json（exe 态 DATA = %USERPROFILE%\.netease-163key-tagger）
 * 这个文件必须进 .gitignore，且绝不能出现在 out/ 的任何报告或日志里。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

/** 凭证里我们真正需要的字段。MUSIC_U 是登录态本体，其余是网易云顺手给的。 */
export const CREDENTIAL_FIELDS = ['MUSIC_U', '__csrf', 'NMTID', 'MUSIC_A', '__remember_me'];

/** 判断一个 cookie 串里是否带着登录态 */
export function hasLoginToken(cookieStr) {
  if (!cookieStr) return false;
  return /(?:^|;\s*)MUSIC_U=[^;]/.test(String(cookieStr));
}

/**
 * 把 Set-Cookie 数组 / Cookie 串统一成「k=v; k=v」。
 * 只保留 CREDENTIAL_FIELDS 里的字段，别把一堆统计 cookie 也存进去。
 */
export function normalizeCookie(input) {
  const pairs = new Map();

  const add = (k, v) => {
    if (!k) return;
    const key = String(k).trim();
    if (!CREDENTIAL_FIELDS.includes(key)) return;
    if (v === undefined || v === null || v === '') return;
    pairs.set(key, String(v).trim());
  };

  if (Array.isArray(input)) {
    // Set-Cookie 原始行：取第一个分号前的 k=v
    for (const line of input) {
      const head = String(line).split(';')[0];
      const idx = head.indexOf('=');
      if (idx > 0) add(head.slice(0, idx), head.slice(idx + 1));
    }
  } else if (typeof input === 'string') {
    for (const part of input.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) add(part.slice(0, idx), part.slice(idx + 1));
    }
  } else if (input && typeof input === 'object') {
    for (const [k, v] of Object.entries(input)) add(k, v);
  }

  return [...pairs.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

/** 从 Cookie 串里取某个字段的值 */
export function cookieValue(cookieStr, name) {
  if (!cookieStr) return '';
  for (const part of String(cookieStr).split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0 && part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return '';
}

/** 凭证文件路径（跟 .config.json 同目录） */
export function credentialPath(dataDir) {
  return path.join(dataDir, 'cookie.json');
}

/**
 * Windows 上把文件 ACL 收成「仅当前用户 + SYSTEM + Administrators」。
 * 用 icacls，不加 /grant:r 到 Everyone，先 /inheritance:r 切断继承。
 * 失败不抛错——权限收紧是尽力而为，主流程不能因此挂掉。
 */
export function tightenAcl(filePath) {
  if (process.platform !== 'win32') {
    // 非 Windows：退化成 0600
    try {
      fs.chmodSync(filePath, 0o600);
      return { ok: true, method: 'chmod', detail: '0600' };
    } catch (e) {
      return { ok: false, method: 'chmod', detail: e.message };
    }
  }

  const user = process.env.USERNAME || os.userInfo().username;
  // /inheritance:r 切断继承；/grant:r 只给当前用户完全控制
  const args = [filePath, '/inheritance:r', '/grant:r', `${user}:F`];
  try {
    const r = spawnSync('icacls', args, { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    if (r.status === 0) {
      return { ok: true, method: 'icacls', detail: `${user}:F, inheritance off` };
    }
    return { ok: false, method: 'icacls', detail: (r.stderr || r.stdout || `exit ${r.status}`).trim() };
  } catch (e) {
    return { ok: false, method: 'icacls', detail: e.message };
  }
}

/**
 * 读凭证。文件不存在 / 解析失败 → 返回 null（当成未登录，不抛错）。
 * @returns {{cookie:string, savedAt:string, nickname?:string, userId?:number, avatarUrl?:string}|null}
 */
export function readCredential(dataDir) {
  const p = credentialPath(dataDir);
  try {
    const raw = fs.readFileSync(p, 'utf8');
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return null;
    const cookie = typeof obj.cookie === 'string' ? obj.cookie : '';
    if (!hasLoginToken(cookie)) return null;
    return {
      cookie,
      savedAt: obj.savedAt || '',
      nickname: obj.nickname || '',
      userId: obj.userId ?? null,
      avatarUrl: obj.avatarUrl || '',
    };
  } catch {
    return null;
  }
}

/**
 * 写凭证。先写临时文件再 rename，避免写一半崩溃留下坏 JSON。
 * @param {string} dataDir
 * @param {{cookie:string, nickname?:string, userId?:number|null, avatarUrl?:string}} cred
 */
export function writeCredential(dataDir, cred) {
  const cookie = normalizeCookie(cred.cookie);
  if (!hasLoginToken(cookie)) {
    throw new Error('writeCredential: cookie 里没有 MUSIC_U，不是有效登录态');
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const p = credentialPath(dataDir);
  const tmp = `${p}.tmp`;
  const payload = {
    cookie,
    savedAt: new Date().toISOString(),
    nickname: cred.nickname || '',
    userId: cred.userId ?? null,
    avatarUrl: cred.avatarUrl || '',
  };
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, p);
  const acl = tightenAcl(p);
  return { path: p, acl, bytes: fs.statSync(p).size };
}

/** 删凭证。不存在也算成功（幂等）。 */
export function clearCredential(dataDir) {
  const p = credentialPath(dataDir);
  try {
    fs.unlinkSync(p);
    return { removed: true, path: p };
  } catch (e) {
    if (e.code === 'ENOENT') return { removed: false, path: p, reason: '不存在' };
    throw e;
  }
}

/**
 * 把 cookie 串打码成可安全出现在日志 / 报告里的形式。
 * 只留前 4 位和后 2 位，中间全星号。
 */
export function maskCookie(cookieStr) {
  if (!cookieStr) return '';
  return String(cookieStr)
    .split(';')
    .map((part) => {
      const idx = part.indexOf('=');
      if (idx <= 0) return part.trim();
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (!v) return `${k}=`;
      if (v.length <= 6) return `${k}=***`;
      return `${k}=${v.slice(0, 4)}${'*'.repeat(Math.min(8, v.length - 6))}${v.slice(-2)}`;
    })
    .join('; ');
}

/**
 * 检查一段文本里有没有泄露完整 cookie。
 * 给自测用：把 out/ 下的报告全扫一遍，任何文件都不许出现真实 MUSIC_U 值。
 */
export function findLeakedCookie(text, cookieStr) {
  if (!text || !cookieStr) return null;
  const musicU = cookieValue(cookieStr, 'MUSIC_U');
  if (!musicU || musicU.length < 8) return null;
  const idx = String(text).indexOf(musicU);
  if (idx < 0) return null;
  return { at: idx, snippet: String(text).slice(Math.max(0, idx - 40), idx + musicU.length + 20) };
}
