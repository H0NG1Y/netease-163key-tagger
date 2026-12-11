#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────
// 本地 Web 服务：把已经验证过的 CLI 包成图形界面。
//
// 设计上刻意不做「把核心逻辑搬进服务进程」的重构：
//   每次操作都 spawn 一个 apply.mjs 子进程，用 --progress 文件回传结构化进度。
// 好处是崩溃隔离（子进程炸了服务还在）、取消简单（杀子进程）、
// 以及 CLI 与 GUI 走的是**同一条代码路径**——CLI 跑通就等于 GUI 跑通。
// ─────────────────────────────────────────────────────────────

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { build163Key, parse163Key } from './lib/163key.mjs';
import { readTags, getProtectedRoots, addProtectedRoot } from './lib/tags.mjs';
import * as api from './lib/netease-api.mjs';
import { isDefiniteUgc, catalogScore, parseFilename, pickBest, DURATION_TOLERANCE_MS } from './lib/match.mjs';
import { systemMusicDir } from './lib/paths.mjs';
import { readCredential, writeCredential, clearCredential, hasLoginToken } from './lib/credential.mjs';
import { createLoginSession, checkLogin, verifyCookie, fetchAccount, importCookie } from './lib/login.mjs';
import { loginViaBrowser, findBrowser } from './lib/browser-login.mjs';
import { toSvg } from './lib/qrcode.mjs';
import { pushRootHistory, removeRootFromHistory, MAX_ROOT_HISTORY } from './lib/root-history.mjs';
import { buildPickFolderCommand } from './lib/pick-folder.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// exe 态由启动器注入：ASSETS 指向释放出来的资源目录，DATA 指向用户数据目录。
// 源码态两者都不设，沿用项目目录（行为和以前完全一致）。
const ASSETS = process.env.NETEASE_163KEY_ASSETS || HERE;
const DATA = process.env.NETEASE_163KEY_DATA || HERE;
const OUT = path.join(DATA, 'out');
const WEB = path.join(ASSETS, 'web');
const CONFIG_FILE = path.join(DATA, '.config.json');
/**
 * exe 态检测：SEA 里 process.execPath 就是打包好的 exe 本身。
 * 判断方式看是否有启动器注入的环境变量，比 require('node:sea') 更可控
 * （后者在 ESM 里拿不到 require，而且源码态也不该走这条路）。
 */
const IS_SEA = !!process.env.NETEASE_163KEY_ASSETS;
const NODE = process.execPath;
const PORT = Number(process.env.PORT || 0);

// ── 配置 ─────────────────────────────────────────────────────

const DEFAULT_CONFIG = {
  // 留空 = 交给 apply.mjs 用「系统自带的音乐文件夹」(%USERPROFILE%\Music)
  root: process.env.NETEASE_163KEY_ROOT || '',
  downloadRoot: '',
  // 额外的只读保护目录：原始素材放这里，工具永远不会往里写
  protect: [],
  searchLimit: 100,
  maxQueries: 2,
  sleepMs: 300,
  // 用户手动选过的音乐目录历史（最多 10 条，最近用的在最前）
  rootHistory: [],
};

function loadConfig() {
  try {
    return { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}
function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_FILE, `${JSON.stringify(cfg, null, 2)}\n`);
}
let config = loadConfig();
delete config.backup; // v0.3.1 起不再有「备份目录」，老配置里的残留字段直接丢掉
if (!Array.isArray(config.rootHistory)) config.rootHistory = [];
if (Array.isArray(config.protect)) for (const d of config.protect) if (d) addProtectedRoot(d);

/** 实际生效的音乐目录：设置里留空就落到系统自带的音乐文件夹 */
const effectiveRoot = () => config.root || systemMusicDir();

// ── 登录（扫码）───────────────────────────────────────────────
// 登录是增强项，不是前置条件：没登录照样匿名搜索/匹配/写标签。
// 凭证文件 cookie.json 只在服务端内存里流转，绝不出现在任何报告、日志、SSE 事件里。

/** 当前进行中的扫码会话（同一时刻只允许一个，避免两个二维码互相抢） */
let loginSession = null;

/**
 * 浏览器登录会话（主推的登录方式）。
 * 起一个真 Chrome 让用户自己登录，我们轮询拿 cookie —— 这样不触发网易云的扫码风控。
 * 状态放模块级是因为登录是一个「跨多个 HTTP 请求」的长流程：
 *   前端 POST /start 之后靠 GET /status 轮询，而不是让一个请求挂 5 分钟。
 */
let browserLogin = null; // { status, startedAt, browser, message, cancelled, result }
let browserLoginToken = 0; // 每次开局自增，旧会话的异步回调靠它作废，防串台

/** 把本地凭证注入 API 请求层；没有就保持匿名 */
function applyStoredCredential() {
  const cred = readCredential(DATA);
  if (cred) api.configureNeteaseApi({ cookie: cred.cookie });
  else api.configureNeteaseApi({ cookie: '' });
  return cred;
}

/** 给前端看的登录态（不含 cookie 本体） */
function loginState() {
  const cred = readCredential(DATA);
  return {
    loggedIn: !!cred,
    nickname: cred?.nickname || '',
    userId: cred?.userId ?? null,
    avatarUrl: cred?.avatarUrl || '',
    savedAt: cred?.savedAt || '',
    pending: loginSession
      ? { status: loginSession.status, code: loginSession.code, unikey: loginSession.unikey }
      : null,
    apiCookieConfigured: !!api.getApiStats?.().cookieConfigured,
  };
}

applyStoredCredential();

/** 扫码会话 → 前端需要的二维码数据（SVG + 兜底 URL） */
function qrPayload(s) {
  return {
    unikey: s.unikey,
    url: s.url,
    svg: toSvg(s.url, { scale: 6, margin: 2 }),
    status: s.status,
    code: s.code,
  };
}

// ── 任务管理 ─────────────────────────────────────────────────

/** 同一时刻只允许一个操作在跑：两个 apply 并发写同一批文件没有任何好处 */
let job = null;
const sseClients = new Set();

function sseSend(type, data) {
  const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function jobSnapshot() {
  if (!job) return { status: 'idle' };
  const { child, timer, ...rest } = job;
  return rest;
}

function finishJob(code, signal) {
  if (!job) return;
  clearInterval(job.timer);
  drainProgress(); // 收尾前把最后几行读完，否则前端会漏掉 done 事件
  job.status = code === 0 ? 'done' : 'failed';
  job.exitCode = code;
  job.signal = signal ?? null;
  job.endedAt = Date.now();
  const snap = jobSnapshot();
  sseSend('job', snap);
  job.child = null;
  job.timer = null;
}

/** 读进度文件里新增的整行并广播 */
function drainProgress() {
  if (!job || !job.progressFile) return;
  let buf;
  try {
    const fd = fs.openSync(job.progressFile, 'r');
    const size = fs.fstatSync(fd).size;
    if (size <= job.offset) {
      fs.closeSync(fd);
      return;
    }
    buf = Buffer.alloc(size - job.offset);
    fs.readSync(fd, buf, 0, buf.length, job.offset);
    fs.closeSync(fd);
    job.offset = size;
  } catch {
    return;
  }
  const text = buf.toString('utf8');
  const lines = text.split('\n');
  // 最后一段可能是被截断的半行，留到下一次；这里用「保留最后一个不完整片段」的策略
  const tail = lines.pop();
  if (tail) {
    job.offset -= Buffer.byteLength(tail, 'utf8');
  }
  for (const line of lines) {
    if (!line.trim()) continue;
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    if (evt.kind === 'done') {
      job.result = evt;
    }
    job.lastEvent = evt;
    sseSend('progress', evt);
  }
}

function startJob(op, args) {
  if (job && job.status === 'running') {
    const e = new Error(`已有任务在跑（${job.op}），先等它结束或取消`);
    e.code = 'busy';
    throw e;
  }
  const progressFile = path.join(OUT, `progress-${op}.jsonl`);
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(progressFile, '');

  const env = { ...process.env };
  const protect = getProtectedRoots().filter(Boolean);
  if (protect.length) env.NETEASE_163KEY_PROTECT = protect.join(path.delimiter);
  env.NETEASE_163KEY_ROOT = effectiveRoot();
  // 子进程要和父进程用同一个数据目录（exe 态是 ~/.netease-163key-tagger）
  env.NETEASE_163KEY_DATA = DATA;

  // 子进程有两种形态：
  //   源码态：node <ASSETS>/apply.mjs scan ...
  //   exe 态 ：<exe> --cli scan ...          （启动器看到 --cli 就转去跑 apply）
  const argv = IS_SEA
    ? ['--cli', op, ...args, '--progress', progressFile]
    : [path.join(ASSETS, 'apply.mjs'), op, ...args, '--progress', progressFile];
  const child = spawn(NODE, argv, { cwd: ASSETS, env, windowsHide: true });

  job = {
    op,
    args,
    progressFile,
    offset: 0,
    child,
    timer: null,
    status: 'running',
    startedAt: Date.now(),
    endedAt: null,
    exitCode: null,
    result: null,
    lastEvent: null,
    log: [],
  };

  const pushLog = (s) => {
    for (const line of String(s).split('\n')) {
      if (line.trim()) job.log.push(line.trimEnd());
    }
    if (job.log.length > 400) job.log.splice(0, job.log.length - 400);
  };
  child.stdout.on('data', pushLog);
  child.stderr.on('data', pushLog);
  child.on('exit', (code, signal) => finishJob(code, signal));
  child.on('error', (e) => {
    pushLog(`spawn 失败: ${e.message}`);
    finishJob(1, null);
  });

  job.timer = setInterval(drainProgress, 120);
  sseSend('job', jobSnapshot());
  return jobSnapshot();
}

function cancelJob() {
  if (!job || job.status !== 'running' || !job.child) return jobSnapshot();
  const pid = job.child.pid;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
  } else {
    job.child.kill('SIGTERM');
  }
  job.status = 'cancelling';
  return jobSnapshot();
}

// ── 文件与报告工具 ───────────────────────────────────────────

const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};
const writeJson = (p, v) => fs.writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`);

const reportPath = () => path.join(OUT, 'matches.json');
const scanPath = () => path.join(OUT, 'scan.json');

function reportRecords() {
  return readJson(reportPath())?.records || [];
}

/** 只允许读 root 之下的文件，防止路径穿越把整个硬盘当音乐库 */
function safeUnderRoot(rel) {
  const root = path.resolve(effectiveRoot());
  const abs = path.resolve(root, rel);
  if (!(abs === root || abs.startsWith(root + path.sep))) throw new Error('路径越界');
  return abs;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.ncm': 'application/octet-stream',
};

function serveStatic(res, file) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    res.writeHead(404).end('not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
  res.end(buf);
}

/** 支持 Range 的音频流，否则 <audio> 拖不动进度条 */
function serveAudio(req, res, abs) {
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    res.writeHead(404).end('not found');
    return;
  }
  const type = MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream';
  const range = req.headers.range;
  if (!range) {
    res.writeHead(200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': st.size });
    fs.createReadStream(abs).pipe(res);
    return;
  }
  const m = /bytes=(\d*)-(\d*)/.exec(range);
  let start = m && m[1] ? Number(m[1]) : 0;
  let end = m && m[2] ? Number(m[2]) : st.size - 1;
  if (!Number.isFinite(start) || start < 0) start = 0;
  if (!Number.isFinite(end) || end >= st.size) end = st.size - 1;
  if (start > end) {
    res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }).end();
    return;
  }
  res.writeHead(206, {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Content-Range': `bytes ${start}-${end}/${st.size}`,
    'Content-Length': end - start + 1,
  });
  fs.createReadStream(abs, { start, end }).pipe(res);
}

// ── 客户端库（只读）─────────────────────────────────────────

function clientLibDir() {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA;
    if (!base) return null;
    return path.join(base, 'Netease', 'CloudMusic', 'Library');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Netease', 'CloudMusic', 'Library');
  }
  return path.join(os.homedir(), '.config', 'netease-cloud-music', 'Library');
}

/**
 * 只读检查客户端「已下载」清单。
 * 必须复制一份再打开：客户端在跑时库文件有 write lock / -journal，
 * 直接开原文件既可能失败，也可能（用非只读方式）干扰客户端。
 */
function readOfflineTracks() {
  const libDir = clientLibDir();
  if (!libDir || !fs.existsSync(path.join(libDir, 'webdb.dat'))) {
    return { found: false, libDir, reason: '找不到客户端的 webdb.dat（是否装过网易云音乐？）' };
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'n163k-'));
  try {
    const dst = path.join(tmp, 'webdb.dat');
    fs.copyFileSync(path.join(libDir, 'webdb.dat'), dst);
    const db = new DatabaseSync(dst, { readOnly: true });
    try {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .all()
        .map((r) => r.name);
      if (!tables.includes('offlineTrack')) {
        return { found: true, libDir, hasOfflineTable: false, tracks: [], count: 0 };
      }
      const rows = db.prepare('SELECT * FROM offlineTrack').all();
      const tracks = rows.map((r) => {
        let state = r.state;
        try {
          if (typeof state === 'string' && /^[[{"]|^\d/.test(state)) state = JSON.parse(state);
        } catch {
          /* 保持原样 */
        }
        return {
          id: r.id,
          type: r.type,
          state,
          completeTime: r.completeTime,
          newRelativePath: r.newRelativePath,
          trackName: r.trackName,
          artistName: r.artistName,
          albumName: r.albumName,
          size: r.size,
        };
      });
      return { found: true, libDir, hasOfflineTable: true, count: tracks.length, tracks };
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ── 建议下载根目录 ───────────────────────────────────────────

function suggestDownloadRoots() {
  const cands = [];
  const add = (p, why) => {
    if (!p) return;
    const n = path.resolve(p);
    if (cands.some((c) => c.path.toLowerCase() === n.toLowerCase())) return;
    if (fs.existsSync(n)) cands.push({ path: n, why, exists: true });
  };
  if (process.platform === 'win32') {
    add(path.join(os.homedir(), 'Music'), '系统「音乐」文件夹');
    add(path.join(os.homedir(), 'Downloads', 'Music'), '下载目录下的 Music');
    add(path.join(os.homedir(), 'Documents', 'CloudMusic'), '常见自定义位置');
  } else if (process.platform === 'darwin') {
    add(path.join(os.homedir(), 'Music'), '系统「音乐」文件夹');
    add(path.join(os.homedir(), 'Music', 'CloudMusic'), '常见自定义位置');
  } else {
    add(path.join(os.homedir(), 'Music'), '系统「音乐」文件夹');
    add(path.join(os.homedir(), 'Music', 'cloudmusic'), '常见自定义位置');
  }
  // library.dat 里出现过、且不是受保护原始素材的目录，也是强线索
  try {
    const libDir = clientLibDir();
    const src = path.join(libDir, 'library.dat');
    if (fs.existsSync(src)) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'n163k-'));
      const dst = path.join(tmp, 'library.dat');
      fs.copyFileSync(src, dst);
      const db = new DatabaseSync(dst, { readOnly: true });
      try {
        const dirs = db.prepare("SELECT dir, count(*) c FROM track WHERE dir IS NOT NULL AND dir<>'' GROUP BY dir").all();
        for (const d of dirs) add(d.dir, `客户端曲库里登记过 ${d.c} 首`);
      } finally {
        db.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  } catch {
    /* 建议不出来就算了，用户自己选 */
  }
  return cands;
}

// ── HTTP ─────────────────────────────────────────────────────

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 4 * 1024 * 1024) return reject(new Error('请求体过大'));
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/**
 * 调 PowerShell 的 FolderBrowserDialog 弹原生目录选择框。
 * 脚本用 -EncodedCommand（UTF-16LE base64）传参：中文初始路径不会像写文件那样被编码打坏，
 * 也干脆不落临时文件，省掉清理。PowerShell 输出强制 UTF-8，Node 侧 toString('utf8') 原样还原。
 * 90 秒超时：超时或异常都返回 {cancelled:true}，绝不把 HTTP 请求挂死。
 */
function pickFolderNative(initialDir) {
  return new Promise((resolve) => {
    // 生产默认 90 秒；测试可用环境变量缩短，避免自动化里真弹框挂死。
    const pickTimeoutMs = Number(process.env.NETEASE_163KEY_PICK_TIMEOUT_MS || 90000);
    let child = null;
    let done = false;
    let timer = null;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    try {
      // -EncodedCommand 要求 UTF-16LE；脚本生成放在纯函数里，中文路径有单测覆盖。
      const encoded = buildPickFolderCommand(initialDir);
      child = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => { stdout += c.toString(); });
      child.stderr.on('data', (c) => { stderr += c.toString(); });
      child.on('error', (e) => finish({ cancelled: true, error: `启动文件夹对话框失败：${e.message}` }));
      child.on('close', (code) => {
        const line = stdout.split(/\r?\n/).find((x) => x.startsWith('selected='));
        if (line) {
          const picked = path.resolve(line.slice('selected='.length).trim());
          try {
            if (fs.statSync(picked).isDirectory()) return finish({ cancelled: false, path: picked });
          } catch {
            return finish({ cancelled: true, error: '所选路径不是有效目录' });
          }
        }
        if (code === 0) return finish({ cancelled: true });
        finish({ cancelled: true, error: `文件夹对话框异常：${stderr.trim().slice(0, 300) || `exit ${code}`}` });
      });
      timer = setTimeout(() => {
        try { child.kill(); } catch { /* 已经退出了 */ }
        finish({ cancelled: true, timeout: true });
      }, pickTimeoutMs);
    } catch (e) {
      finish({ cancelled: true, error: `文件夹对话框异常：${e.message}` });
    }
  });
}

async function handleApi(req, res, url) {
  const p = url.pathname;

  if (p === '/api/state') {
    const rep = readJson(reportPath());
    const scan = readJson(scanPath());
    return json(res, 200, {
      config,
      protectedRoots: getProtectedRoots(),
      hasScan: !!scan,
      scan: scan ? { root: scan.root, count: scan.count, fmtCount: scan.fmtCount, withKey: (scan.records || []).filter((r) => r.hasKey).length } : null,
      report: rep ? { root: rep.root, total: rep.total, auto: rep.auto, review: rep.review, generatedAt: rep.generatedAt } : null,
      job: jobSnapshot(),
      apiBase: api.NETEASE_BASE ?? null,
    });
  }

  if (p === '/api/login/state') {
    return json(res, 200, loginState());
  }

  // 开一个新的扫码会话，返回二维码 SVG（前端直接塞进弹层）
  if (p === '/api/login/start' && req.method === 'POST') {
    if (loginSession && loginSession.status !== 'expired') {
      // 已经有一个在等，直接复用它，别让用户看到两个二维码
      return json(res, 200, { ok: true, reused: true, ...qrPayload(loginSession) });
    }
    try {
      const s = await createLoginSession();
      loginSession = { ...s, status: 'waiting', code: 801, createdAt: Date.now() };
      return json(res, 200, { ok: true, ...qrPayload(loginSession) });
    } catch (e) {
      loginSession = null;
      return json(res, 500, { ok: false, error: e.message });
    }
  }

  // 轮询：前端每 2 秒打一次，服务端去问网易云
  if (p === '/api/login/poll') {
    if (!loginSession) return json(res, 200, { ok: false, reason: 'no-session', status: 'expired', code: 800 });
    // 本地也判一次过期：网易云的 unikey 大约 5 分钟，这里按 4 分钟兜底
    if (Date.now() - loginSession.createdAt > 4 * 60 * 1000 && loginSession.status === 'waiting') {
      loginSession = { ...loginSession, status: 'expired', code: 800 };
      return json(res, 200, { ok: false, reason: 'expired', status: 'expired', code: 800 });
    }
    try {
      const r = await checkLogin(loginSession.unikey);
      // [DIAG-LOGIN] 临时诊断：定位「手机点确认后一直卡在 802」。撤除时删掉这个 if 块即可。
      // r.raw 是响应体（不含 cookie 值，cookie 只在 Set-Cookie 头里，那边已打码）；env 开关与 login.mjs 共用。
      if (process.env.NETEASE_DIAG_LOGIN === '1') {
        console.log(
          `[DIAG-POLL] status=${r.status} code=${r.code} cookie=${r.cookie ? 'YES' : 'NO'} raw=${JSON.stringify(r.raw)}`,
        );
      }
      loginSession = { ...loginSession, status: r.status, code: r.code };
      if (r.status === 'expired') {
        return json(res, 200, { ok: false, reason: 'expired', status: 'expired', code: r.code });
      }
      // 风控拦截（8821 / -462 / ...）：这不是「再等等就好」，得让用户换环境或改用手动导入。
      // 会话直接废掉，避免「换一张」又拿回同一个被拦的码。
      if (r.status === 'blocked') {
        loginSession = null;
        return json(res, 200, {
          ok: false,
          reason: 'blocked',
          status: 'blocked',
          code: r.code,
          message: r.message || '',
          redirectUrl: r.redirectUrl || '',
          captchaId: r.captchaId || '',
        });
      }
      if (r.status === 'confirmed') {
        if (!r.cookie) {
          loginSession = null;
          return json(res, 200, { ok: false, reason: 'no-cookie', status: 'confirmed', code: r.code });
        }
        const acc = await fetchAccount(r.cookie);
        const info = writeCredential(DATA, {
          cookie: r.cookie,
          nickname: acc.nickname || '',
          userId: acc.userId ?? null,
          avatarUrl: acc.avatarUrl || '',
        });
        api.configureNeteaseApi({ cookie: r.cookie });
        loginSession = null;
        return json(res, 200, {
          ok: true,
          status: 'confirmed',
          code: r.code,
          nickname: acc.nickname || '',
          userId: acc.userId ?? null,
          avatarUrl: acc.avatarUrl || '',
          acl: info.acl,
        });
      }
      return json(res, 200, { ok: true, status: r.status, code: r.code, message: r.message || '' });
    } catch (e) {
      // 单次轮询失败不算登录失败，前端会继续轮询
      return json(res, 200, { ok: false, reason: 'poll-error', status: loginSession.status, error: e.message });
    }
  }

  if (p === '/api/login/cancel' && req.method === 'POST') {
    loginSession = null;
    return json(res, 200, { ok: true });
  }

  // 联网校验当前凭证是否还有效（whoami 的 Web 版）
  if (p === '/api/login/verify' && req.method === 'POST') {
    const cred = readCredential(DATA);
    if (!cred) return json(res, 200, { valid: false, reason: '未登录' });
    const v = await verifyCookie(cred.cookie);
    if (v.valid && (v.nickname !== cred.nickname || v.userId !== cred.userId)) {
      try {
        writeCredential(DATA, { ...cred, nickname: v.nickname, userId: v.userId, avatarUrl: v.avatarUrl });
      } catch {
        /* 回写失败不影响结论 */
      }
    }
    if (!v.valid) {
      // 失效就顺手清掉，免得每次请求都带着一个废 cookie
      clearCredential(DATA);
      api.configureNeteaseApi({ cookie: '' });
    }
    return json(res, 200, { valid: v.valid, nickname: v.nickname, userId: v.userId, avatarUrl: v.avatarUrl, reason: v.reason });
  }

  if (p === '/api/login/logout' && req.method === 'POST') {
    const r = clearCredential(DATA);
    api.configureNeteaseApi({ cookie: '' });
    loginSession = null;
    return json(res, 200, { ok: true, removed: r.removed });
  }

  /**
   * 浏览器登录：开真 Chrome 让用户自己登录，我们自动读 cookie。
   * 这是主推方式 —— 真实浏览器里登录不会触发 8821 风控。
   *
   * 流程拆成 POST /start 起头 + GET /status 轮询，避免一个请求挂 5 分钟：
   *   POST /api/login/browser/start  → { ok, browser }
   *   GET  /api/login/browser/status → { status: running|done|failed, message, account? }
   *   POST /api/login/browser/cancel → 中止并清理
   */
  if (p === '/api/login/browser/start' && req.method === 'POST') {
    // 允许前端指定优先浏览器：'auto'（默认，正在用的优先）/ 'edge' / 'chrome'
    let prefer = 'auto';
    try {
      const b = JSON.parse((await readBody(req)) || '{}');
      const v = String(b.prefer || '').toLowerCase();
      if (v === 'edge' || v === 'chrome') prefer = v;
    } catch {
      /* 空body/非JSON = auto */
    }
    const found = findBrowser({ prefer });
    if (!found) {
      return json(res, 200, {
        ok: false,
        reason: 'no-browser',
        error: '没找到 Edge 或 Chrome。请改用「手动导入 Cookie」。',
      });
    }
    if (browserLogin && browserLogin.status === 'running') {
      // 已经在等了，别开第二个浏览器窗口
      return json(res, 200, { ok: true, reused: true, browser: browserLogin.browser, status: 'running' });
    }

    const token = ++browserLoginToken;
    browserLogin = {
      status: 'running',
      startedAt: Date.now(),
      browser: found.name,
      message: `正在打开 ${found.name}…`,
      cancelled: false,
      result: null,
    };

    // 后台跑，立刻返回，前端轮询 /status
    (async () => {
      try {
        const r = await loginViaBrowser({
          timeoutMs: 5 * 60 * 1000,
          intervalMs: 1500,
          prefer,
          isCancelled: () => browserLoginToken !== token || !!browserLogin?.cancelled,
          onEvent: (e) => {
            if (browserLoginToken !== token) return;
            if (e.type === 'waiting') browserLogin.message = e.message;
            else if (e.type === 'launching') browserLogin.message = `正在打开 ${e.browser}…`;
            else if (e.type === 'browser-ready') browserLogin.message = `登录小窗已打开，请在里面登录网易云音乐`;
          },
        });

        if (browserLoginToken !== token) return; // 已被新一轮顶替，丢弃结果

        // 窗口被关时可能「抢救」到 cookie（用户登录完直接关窗），一样按成功处理
        const rescuedCookie = r.cookie || '';
        if (rescuedCookie && hasLoginToken(rescuedCookie)) {
          const v = await verifyCookie(rescuedCookie);
          if (!v.valid) {
            browserLogin = {
              ...browserLogin,
              status: 'failed',
              message: `读到了登录态但校验不通过：${v.reason || '未知原因'}`,
            };
            return;
          }
          const info = writeCredential(DATA, {
            cookie: rescuedCookie,
            nickname: v.nickname || '',
            userId: v.userId ?? null,
            avatarUrl: v.avatarUrl || '',
          });
          api.configureNeteaseApi({ cookie: rescuedCookie });
          loginSession = null;
          browserLogin = {
            ...browserLogin,
            status: 'done',
            message: `登录成功：${v.nickname || '(无昵称)'}`,
            result: {
              nickname: v.nickname || '',
              userId: v.userId ?? null,
              avatarUrl: v.avatarUrl || '',
              acl: info.acl,
              browser: r.browser || found.name,
            },
          };
          return;
        }

        browserLogin = {
          ...browserLogin,
          status: 'failed',
          message:
            r.reason === 'cancelled'
              ? '已取消'
              : r.reason === 'window-closed'
                ? '浏览器窗口被关闭，没有读到登录态'
                : r.reason === 'timeout'
                  ? '等了 5 分钟没检测到登录，请重试'
                  : r.detail || r.reason || '浏览器登录失败',
        };
      } catch (e) {
        if (browserLoginToken !== token) return;
        browserLogin = { ...browserLogin, status: 'failed', message: `浏览器登录出错：${e.message}` };
      }
    })();

    return json(res, 200, { ok: true, browser: found.name, status: 'running' });
  }

  if (p === '/api/login/browser/status') {
    if (!browserLogin) return json(res, 200, { status: 'idle' });
    return json(res, 200, {
      status: browserLogin.status,
      browser: browserLogin.browser,
      message: browserLogin.message,
      elapsedMs: Date.now() - browserLogin.startedAt,
      ...(browserLogin.result || {}),
    });
  }

  if (p === '/api/login/browser/cancel' && req.method === 'POST') {
    if (browserLogin && browserLogin.status === 'running') {
      browserLogin = { ...browserLogin, cancelled: true, status: 'failed', message: '已取消' };
    }
    return json(res, 200, { ok: true });
  }

  /**
   * 手动导入 Cookie —— 绕开扫码风控的主方案。
   * 请求体 { cookie: "MUSIC_U=xxx" }（也可以是完整 Cookie 串）。
   *
   * 安全口径：这里收到的 cookie **绝不**写日志、绝不回显、绝不进 out/ 报告。
   * 回包里只有昵称 / uid / 头像，以及「校验为什么没过」这一类不含凭证的说明。
   */
  if (p === '/api/login/import' && req.method === 'POST') {
    let body;
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch {
      return json(res, 400, { ok: false, reason: '请求体不是合法 JSON' });
    }
    const raw = typeof body.cookie === 'string' ? body.cookie : '';
    let r;
    try {
      r = await importCookie(raw);
    } catch (e) {
      return json(res, 200, { ok: false, reason: `校验失败：${e.message}` });
    }
    if (!r.ok) {
      // 注意：r.cookie 这里可能带值，但**不返回给前端**，只在服务端内部流转
      return json(res, 200, { ok: false, reason: r.reason || '导入失败', needsLoginToken: !!r.needsLoginToken });
    }
    try {
      const info = writeCredential(DATA, {
        cookie: r.cookie,
        nickname: r.account.nickname || '',
        userId: r.account.userId ?? null,
        avatarUrl: r.account.avatarUrl || '',
      });
      api.configureNeteaseApi({ cookie: r.cookie });
      loginSession = null; // 已经拿到正牌凭证，没在等的扫码会话留着没意义
      return json(res, 200, {
        ok: true,
        nickname: r.account.nickname || '',
        userId: r.account.userId ?? null,
        avatarUrl: r.account.avatarUrl || '',
        acl: info.acl,
      });
    } catch (e) {
      return json(res, 200, { ok: false, reason: `保存凭证失败：${e.message}` });
    }
  }

  if (p === '/api/config' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)) || '{}');
    for (const k of ['root', 'downloadRoot']) {
      if (typeof body[k] === 'string') config[k] = body[k].trim();
    }
    for (const k of ['searchLimit', 'maxQueries', 'sleepMs']) {
      if (body[k] != null && Number.isFinite(Number(body[k]))) config[k] = Number(body[k]);
    }
    // 保存非空音乐目录时，自动记入历史（置顶/去重/上限由纯函数负责）
    if (config.root) config.rootHistory = pushRootHistory(config.rootHistory, config.root);
    // 也接受前端整体覆盖（单条删/清空走专门的接口，这里只接受数组）
    if (Array.isArray(body.rootHistory)) {
      config.rootHistory = pushRootHistory(body.rootHistory, config.root || '', MAX_ROOT_HISTORY);
    }
    saveConfig(config);
    return json(res, 200, { ok: true, config, root: effectiveRoot(), protectedRoots: getProtectedRoots() });
  }

  if (p === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    res.write(`event: job\ndata: ${JSON.stringify(jobSnapshot())}\n\n`);
    sseClients.add(res);
    const ka = setInterval(() => {
      try {
        res.write(': keep-alive\n\n');
      } catch {
        /* 下面会在 close 时清掉 */
      }
    }, 20000);
    req.on('close', () => {
      clearInterval(ka);
      sseClients.delete(res);
    });
    return;
  }

  if (p === '/api/job') {
    if (url.searchParams.get('cancel')) return json(res, 200, cancelJob());
    return json(res, 200, jobSnapshot());
  }

  if (p === '/api/cancel' && req.method === 'POST') {
    return json(res, 200, cancelJob());
  }

  if (p === '/api/scan' && req.method === 'POST') {
    return json(res, 200, startJob('scan', ['--root', effectiveRoot(), '--out', scanPath()]));
  }

  if (p === '/api/match' && req.method === 'POST') {
    const args = [
      '--root',
      effectiveRoot(),
      '--report',
      reportPath(),
      '--search-limit',
      String(config.searchLimit),
      '--max-queries',
      String(config.maxQueries),
      '--sleep',
      String(config.sleepMs),
    ];
    // 允许对单个文件重跑匹配（复核界面点「重新匹配」）
    const one = url.searchParams.get('file');
    if (one) args.push('--only', one);
    return json(res, 200, startJob('match', args));
  }

  if (p === '/api/apply' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)) || '{}');
    const args = ['--report', reportPath()];
    if (body.write) args.push('--write');
    if (body.includeReview) args.push('--include-review');
    if (body.all) args.push('--all');
    // 元数据改写是「会改变你看到的东西」的操作，必须显式传才会做
    if (body.meta || body.cover) args.push('--meta');
    if (body.cover) args.push('--cover');
    return json(res, 200, startJob('apply', args));
  }

  if (p === '/api/verify' && req.method === 'POST') {
    const args = ['--root', effectiveRoot(), '--report', reportPath(), '--out', path.join(OUT, 'verify.json')];
    return json(res, 200, startJob('verify', args));
  }

  if (p === '/api/report') {
    const rep = readJson(reportPath());
    if (!rep) return json(res, 404, { error: '还没有匹配报告，先跑匹配' });
    // 顺手把「磁盘上现在到底是什么状态」标出来：报告说生成了 key ≠ 已经写进文件。
    // 57 个文件读一遍约 0.7s，比让用户猜「到底写没写」划算。
    for (const r of rep.records || []) {
      try {
        const t = readTags(path.join(rep.root, r.file));
        r.onDisk = t.key163 ? (t.key163 === r.key163 ? 'match' : 'differs') : null;
        r.onDiskMusicId = t.key163 ? (parse163Key(t.key163)?.musicId ?? null) : null;
      } catch (e) {
        r.onDisk = 'error';
        r.onDiskError = e.message;
      }
    }
    return json(res, 200, rep);
  }

  if (p === '/api/scan-result') {
    return json(res, 200, readJson(scanPath()) || null);
  }

  if (p === '/api/verify-result') {
    return json(res, 200, readJson(path.join(OUT, 'verify.json')) || null);
  }

  if (p === '/api/audio') {
    try {
      return serveAudio(req, res, safeUnderRoot(url.searchParams.get('file') || ''));
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
  }

  // 用户在复核界面手动指定某个候选：按该 musicId 重新生成 key163 并写回报告
  if (p === '/api/choose' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)) || '{}');
    const file = String(body.file || '');
    if (!file) return json(res, 400, { error: '缺少 file 参数' });
    const rep = readJson(reportPath());
    if (!rep) return json(res, 404, { error: '先跑匹配' });
    const rec = (rep.records || []).find((r) => r.file === file);
    if (!rec) return json(res, 404, { error: '报告里没有这个文件' });

    // 撤销要在校验 musicId 之前处理——clear 请求本来就不带 musicId
    if (body.clear) {
      rec.manual = null;
      writeJson(reportPath(), rep);
      return json(res, 200, { ok: true, cleared: true, record: rec });
    }

    const musicId = Number(body.musicId);
    if (!Number.isFinite(musicId) || musicId <= 0) return json(res, 400, { error: 'musicId 无效' });

    const abs = path.join(rep.root, file);
    let tags = {};
    try {
      tags = readTags(abs);
    } catch {
      /* 读不到就用报告里的 */
    }
    let detail;
    try {
      detail = await api.getSongDetail(musicId);
    } catch (e) {
      return json(res, 502, { error: `取歌曲详情失败：${e.message}` });
    }
    let meta;
    try {
      meta = api.to163Meta(detail, {
        format: rec.format,
        localDurationMs: tags.durationMs ?? rec.localDurationMs,
        bitrate: tags.bitrate ?? undefined,
      });
    } catch (e) {
      return json(res, 500, { error: `生成元数据失败：${e.message}` });
    }
    const key163 = build163Key(meta);
    const back = parse163Key(key163);
    if (!back || back.musicId !== meta.musicId) return json(res, 500, { error: '编码自校验失败' });

    rec.key163 = key163;
    rec.keyLength = key163.length;
    rec.meta = meta;
    rec.manual = { id: musicId, name: meta.musicName, at: new Date().toISOString() };
    rec.best = {
      id: musicId,
      name: meta.musicName,
      artists: (meta.artist || []).map((a) => ({ name: a[0], id: a[1] })),
      album: meta.album,
      durationMs: meta.duration,
      score: 1,
    };
    rec.error = null;
    rec.warnings = [];
    writeJson(reportPath(), rep);
    return json(res, 200, { ok: true, record: rec });
  }

  // 「搜索并对比」：关键词搜 / 直接给歌曲 ID / 粘贴分享链接，三种都收。
  // 回包里带上封面、正版/UGC 标记、以及与本地文件的时长差，让用户在界面上直接比对挑选。
  if (p === '/api/search' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)) || '{}');
    const keyword = String(body.keyword || '').trim();

    // 支持三种输入：纯数字 id、music.163.com/song?id=xxx、分享短链里的 id=
    const m = keyword.match(/[?&]id=(\d+)/) || keyword.match(/(?:^|\D)(\d{5,})(?:\D|$)/);
    const explicit = Number(body.musicId);
    const byId = Number.isFinite(explicit) && explicit > 0 ? explicit : m ? Number(m[1]) : null;

    // 本地文件的时长，用来算 Δ（对比就靠它）
    let localDurationMs = null;
    const file = String(body.file || '');
    if (file) {
      try {
        const rep = readJson(reportPath());
        const rec = (rep?.records || []).find((r) => r.file === file);
        localDurationMs = Number.isFinite(rec?.localDurationMs) ? rec.localDurationMs : null;
        if (!localDurationMs && rep?.root) localDurationMs = readTags(path.join(rep.root, file))?.durationMs ?? null;
      } catch {
        /* 取不到就不给 Δ */
      }
    }
    const deltaOf = (ms) =>
      Number.isFinite(localDurationMs) && Number.isFinite(ms) && ms > 0 ? ms - localDurationMs : null;

    // 搜索结果 → 统一卡片数据
    // 注意：mapSong() 的 album 只有 {id,name}（契约里没放封面），封面得从 raw.al / raw.album 捞。
    const picOf = (h) => h.album?.picUrl || h.raw?.al?.picUrl || h.raw?.album?.picUrl || null;
    const hitFromSearch = (h) => ({
      id: h.id,
      name: h.name,
      artists: (h.artists || []).map((a) => a.name),
      artistIds: (h.artists || []).map((a) => a.id),
      album: h.album?.name ?? null,
      albumId: h.album?.id ?? null,
      picUrl: picOf(h),
      durationMs: h.durationMs,
      fee: h.raw?.fee ?? h.fee ?? null,
      bitrate: null,
      ugc: isDefiniteUgc(h),
      catalog: Number(catalogScore(h).toFixed(3)),
      localDeltaMs: deltaOf(h.durationMs),
    });

    // 详情（163key meta 形状）→ 统一卡片数据
    const hitFromMeta = (meta) => {
      const arts = (meta.artist || []).map((a) => ({ name: a[0], id: a[1] }));
      const cand = { artists: arts, album: { name: meta.album } };
      return {
        id: meta.musicId,
        name: meta.musicName,
        artists: arts.map((a) => a.name),
        artistIds: arts.map((a) => a.id),
        album: meta.album || null,
        albumId: meta.albumId ?? null,
        picUrl: meta.albumPic || null,
        durationMs: meta.duration,
        fee: null,
        bitrate: meta.bitrate ?? null,
        ugc: isDefiniteUgc(cand),
        catalog: Number(catalogScore(cand).toFixed(3)),
        localDeltaMs: deltaOf(meta.duration),
      };
    };

    try {
      if (byId) {
        const meta = await api.getSongDetail(byId);
        return json(res, 200, { keyword: String(byId), byId: true, localDurationMs, hits: meta ? [hitFromMeta(meta)] : [] });
      }
      if (!keyword) return json(res, 400, { error: '关键词或歌曲 ID 至少给一个' });
      const hits = await api.searchSong({ keyword, limit: Math.min(100, Number(body.limit) || 30) });
      // 用 lib/match.mjs 的权威打分排序，而不是在 UI 层另造一套——
      // 只按「时长差最小」会把翻唱排到原唱前面（实测翻唱能差 0.7s、原唱差 1.5s）。
      // 这里复用与自动匹配完全相同的判据（歌名/歌手/时长/专辑/曲库身份），
      // 保证「界面上第一眼看到的那条」就是引擎会选的那条。
      let ordered = (hits || []).map(hitFromSearch);
      if (file) {
        try {
          const rep = readJson(reportPath());
          const rec = (rep?.records || []).find((r) => r.file === file);
          const parsed = rec?.parsed
            ? parseFilename(rec.file)
            : parseFilename(file);
          const { ranked } = pickBest(
            (hits || []).map((h) => ({
              id: h.id,
              name: h.name,
              artists: h.artists || [],
              album: h.album || {},
              durationMs: h.durationMs,
            })),
            parsed,
            {
              localDurationMs,
              localAlbum: rec?.localAlbum ?? null,
              localArtists: parsed.artists,
            },
          );
          const byIdMap = new Map(ordered.map((h) => [h.id, h]));
          ordered = ranked
            .map((r) => {
              const card = byIdMap.get(r.id);
              if (!card) return null;
              card.score = Number(r.score.toFixed(4));
              card.parts = r.parts;
              card.auto = false;
              return card;
            })
            .filter(Boolean);
          // 补上任何被 pickBest 丢掉的（理论上不会有，保险起见）
          const seen = new Set(ordered.map((h) => h.id));
          for (const h of (hits || []).map(hitFromSearch)) if (!seen.has(h.id)) ordered.push(h);
        } catch {
          /* 打分失败就退回接口原始顺序 */
        }
      }
      return json(res, 200, {
        keyword,
        byId: false,
        localDurationMs,
        durationToleranceMs: DURATION_TOLERANCE_MS,
        rankedByEngine: !!file,
        hits: ordered,
      });
    } catch (e) {
      return json(res, 502, { error: `搜索失败：${e.message}` });
    }
  }

  // 批量：给所有「待复核」文件，用引擎打分把最佳候选重新挑一遍并写回报告。
  // 只处理 medium（有候选、时长也大致对，只是没过 auto 阈值）的；
  // 时长明确不符 / UGC 冒充的仍然留给人工，不在这里替用户拍板。
  if (p === '/api/pick-all' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)) || '{}');
    const dryRun = body.dryRun !== false;
    const rep = readJson(reportPath());
    if (!rep) return json(res, 404, { error: '先跑匹配' });
    const targets = (rep.records || []).filter(
      (r) => !r.manual && !r.auto && r.confidence === 'medium' && !r.ugc && !r.durationMismatch && (r.top || []).length,
    );
    const plan = [];
    for (const rec of targets) {
      const cand = (rec.top || []).slice().sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0];
      if (!cand) continue;
      plan.push({
        file: rec.file,
        pick: { id: cand.id, name: cand.name, artists: cand.artists, album: cand.album, durationMs: cand.durationMs, score: cand.score },
        current: rec.best ? { id: rec.best.id, name: rec.best.name } : null,
        sameAsCurrent: rec.best?.id === cand.id,
      });
    }
    if (dryRun) {
      return json(res, 200, { dryRun: true, total: targets.length, plan });
    }
    let applied = 0;
    const failed = [];
    for (const item of plan) {
      const rec = (rep.records || []).find((r) => r.file === item.file);
      if (!rec) continue;
      try {
        const abs = path.join(rep.root, rec.file);
        let tags = {};
        try {
          tags = readTags(abs);
        } catch {}
        const detail = await api.getSongDetail(item.pick.id);
        const meta = api.to163Meta(detail, {
          format: rec.format,
          localDurationMs: tags.durationMs ?? rec.localDurationMs,
          bitrate: tags.bitrate ?? undefined,
        });
        const key163 = build163Key(meta);
        const back = parse163Key(key163);
        if (!back || back.musicId !== meta.musicId) throw new Error('编码自校验失败');
        rec.key163 = key163;
        rec.keyLength = key163.length;
        rec.meta = meta;
        rec.manual = { id: meta.musicId, name: meta.musicName, at: new Date().toISOString(), by: 'pick-all' };
        rec.best = {
          id: meta.musicId,
          name: meta.musicName,
          artists: (meta.artist || []).map((a) => ({ name: a[0], id: a[1] })),
          album: meta.album,
          durationMs: meta.duration,
          score: item.pick.score ?? null,
        };
        rec.error = null;
        rec.warnings = [];
        applied++;
      } catch (e) {
        failed.push({ file: item.file, error: e.message });
      }
    }
    writeJson(reportPath(), rep);
    return json(res, 200, { dryRun: false, total: targets.length, applied, failed, plan });
  }

  if (p === '/api/download-roots') {
    return json(res, 200, { clientLibDir: clientLibDir(), candidates: suggestDownloadRoots() });
  }

  // 音乐目录候选：默认只给系统音乐夹一个。
  // 其他本地目录走「浏览…」原生对话框手选，历史走单独的接口，不再堆一排在设置面板里。
  if (p === '/api/music-roots') {
    const sys = systemMusicDir();
    let exists = false;
    try {
      exists = fs.statSync(sys).isDirectory();
    } catch {
      /* 系统音乐夹可能还没建，仍然返回路径给前端展示 */
    }
    return json(res, 200, {
      systemMusicDir: sys,
      candidates: exists ? [{ path: sys, label: '系统「音乐」文件夹（默认）' }] : [],
    });
  }

  // 历史记录：DELETE /api/root-history?path=xxx 删单条（归一匹配）；不带 path 清空。
  if (p === '/api/root-history' && req.method === 'DELETE') {
    const target = url.searchParams.get('path');
    config.rootHistory = target ? removeRootFromHistory(config.rootHistory, target) : [];
    saveConfig(config);
    return json(res, 200, { ok: true, rootHistory: config.rootHistory });
  }

  if (p === '/api/offline') {
    try {
      return json(res, 200, readOfflineTracks());
    } catch (e) {
      return json(res, 500, { found: false, error: e.message });
    }
  }

  // 原生文件夹选择对话框：浏览器拿不到绝对路径，只能由本地服务弹系统框。
  // 只在用户点「浏览…」时调用；90 秒无人操作自动超时，临时脚本用完即删。
  if (p === '/api/pick-folder' && req.method === 'POST') {
    if (process.platform !== 'win32') {
      return json(res, 200, { cancelled: true, error: '仅在 Windows 上支持原生目录选择' });
    }
    let initial = '';
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      if (typeof body.initial === 'string') initial = body.initial.trim();
    } catch {
      /* 空 body 也允许，直接打开默认位置 */
    }
    const result = await pickFolderNative(initial);
    return json(res, 200, result);
  }

  if (p === '/api/log') {
    return json(res, 200, { log: job?.log || [] });
  }

  return json(res, 404, { error: 'no such api' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    const abs = path.resolve(WEB, rel);
    if (!abs.startsWith(path.resolve(WEB))) {
      res.writeHead(403).end('forbidden');
      return;
    }
    return serveStatic(res, abs);
  } catch (e) {
    try {
      json(res, 500, { error: e.message });
    } catch {
      /* 响应已经发出去了 */
    }
  }
});

server.listen(PORT, '127.0.0.1', () => {
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;
  console.log(`netease-163key-tagger 已启动：${url}`);
  console.log(`音乐目录: ${effectiveRoot()}${config.root ? '' : '  （系统音乐文件夹，没设置过就用它）'}`);
  console.log('按 Ctrl+C 停止服务。');
  if (process.env.NO_OPEN !== '1') {
    const cmd =
      process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
    spawn(process.platform === 'win32' ? 'cmd' : 'sh', process.platform === 'win32' ? ['/c', cmd] : ['-c', cmd], {
      windowsHide: true,
      stdio: 'ignore',
      detached: true,
    }).unref();
  }
});
