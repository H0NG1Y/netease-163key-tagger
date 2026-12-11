/**
 * browser-login.mjs —— 开一个真浏览器让用户登录，然后自动把 cookie 读回来。
 *
 * 为什么要有这条路：
 *   网易云对「第三方发起扫码登录」有 IP / 环境级风控（实测会返回 8821 + 行为验证码，
 *   redirectUrl 指向 qa-yyy.igame.163.com/anquanhuanjingfengxian）。改参数绕不过去，
 *   社区验证 type=3 新接口同样被拦。
 *   但在**真实的 Chrome 里正常登录**，风控眼里就是一个普通用户，压根不触发。
 *   所以主推这条路：点一下 → 弹出浏览器 → 用户自己登录 → 我们读走 cookie → 关窗清理。
 *
 * 技术选择（刻意为之，别改）：
 *   · **零依赖**：Node 26 内置 WebSocket，CDP 直接连，不需要 puppeteer / playwright。
 *     这是项目的底线（运行时零依赖，SEA 单文件才成立）。
 *   · **有头模式**：用户必须能看见、能操作、能扫码。
 *   · **独立临时 profile**：不碰用户日常 Chrome。好处有三：
 *       ① 不污染用户浏览器 ② 不需要用户先关掉所有 Chrome 窗口
 *       ③ 工具只能看到这个临时 profile 的 cookie，读不到用户别的网站，隐私边界干净
 *   · **只读不写**：我们只调 Network.getAllCookies 读，不改用户的任何东西。
 *
 * 安全口径：
 *   · cookie 值绝不进日志 / out/ 报告 / 界面可见文本；本文件里的日志一律走 maskCookie。
 *   · 不加 --disable-web-security、不加 --remote-allow-origins=*。
 *   · 临时 profile 用完就删（先退进程再递归删；删不掉只记 warn，不算失败）。
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

import { normalizeCookie, hasLoginToken } from './credential.mjs';

/** 登录页。让它自己跳登录框，比我们拼参数稳。 */
const LOGIN_URL = 'https://music.163.com';

/**
 * 用 Chrome 的 --app= 模式开窗：无地址栏、无标签栏、无工具栏，只剩一条标题栏，
 * 观感就是「用 Google 账号登录」那种独立小窗。
 *
 * 尺寸是实测出来的，不是拍的：网易云 PC 站的登录弹层固定 542×433 且不接受响应式压缩，
 * 窄于 560 宽就会把弹层左边裁掉（实测 500 宽时弹层 x=-29，左侧出画）。
 * 580×740 给视口留到 564×701，弹层左右各余 11px，是能完整装下的最小舒服值。
 */
const APP_WINDOW = { width: 580, height: 740 };

/**
 * Chromium 内核浏览器候选。**顺序有意义**：用户正在用的那个排前面。
 *
 * 为什么不再固定 Chrome 优先：Windows 上 Edge 是系统自带、也是绝大多数人日常在用的
 * Chromium 浏览器。以前写死 Chrome 优先，会出现「用户平时用 Edge，工具却去开 Chrome」
 * 的错位——用户视野里只有自己那个 Edge 窗口，以为工具开的窗没关，实际是两个东西。
 * 现在按「① 正在运行的 ② Edge ③ Chrome」挑，尽量跟用户眼前的浏览器对上。
 */
const BROWSER_CANDIDATES = [
  {
    name: 'Edge',
    proc: 'msedge.exe',
    paths: [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Microsoft\\Edge\\Application\\msedge.exe') : '',
    ],
  },
  {
    name: 'Chrome',
    proc: 'chrome.exe',
    paths: [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe') : '',
    ],
  },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 最多等 ms 毫秒，但只要 shouldWake() 变真就立刻返回。
 * 用来让「网络层看到 MUSIC_U」这种信号能提前打断轮询间隔，登录成功几乎是即时反馈。
 */
async function sleepUntil(shouldWake, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (shouldWake()) return;
    await sleep(Math.min(120, Math.max(20, deadline - Date.now())));
  }
}

/**
 * 找出此刻正在运行的浏览器进程名集合（只看进程在不在，不碰用户的进程）。
 * 用途：优先选用户日常在用的那个浏览器，避免「用户用 Edge，工具却开 Chrome」。
 */
function runningBrowserProcs() {
  const out = new Set();
  try {
    const r = spawnSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe' or Name='chrome.exe'\" | " +
          'ForEach-Object { $_.Name }',
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 6000 }
    );
    for (const line of (r.stdout || '').split(/\r?\n/)) {
      const n = line.trim().toLowerCase();
      if (n === 'msedge.exe' || n === 'chrome.exe') out.add(n);
    }
  } catch {
    /* 查不到就当没有在跑的，退回默认顺序 */
  }
  return out;
}

/**
 * 找一个 Chromium 内核浏览器。
 *
 * 查找顺序（**别随便改**）：
 *   ① 先把「此刻正在运行」的浏览器挑出来 → 用户眼前那个很可能就是它
 *   ② 没在跑的按候选表顺序（Edge → Chrome）
 *   ③ 都找不到再查注册表 App Paths（覆盖装在非默认盘 / 绿色版）
 *
 * 为什么 ① 优先：Windows 自带 Edge，绝大多数人日常就用 Edge。以前写死 Chrome 优先，
 * 会出现「用户明明在用 Edge，工具却去开一个 Chrome 小窗」的错位——用户只看见自己的
 * Edge 没关，以为工具报错在胡说（这正是用户报「说退出了但窗口还在」的成因之一）。
 *
 * @param {{prefer?:string}} [opts] prefer: 'edge' | 'chrome' | 'auto'，默认 auto
 * @returns {{name:string, path:string}|null}
 */
export function findBrowser(opts = {}) {
  const prefer = String(opts.prefer || 'auto').toLowerCase();

  /** 按候选表找这台机器上装了哪个 */
  const installed = [];
  for (const b of BROWSER_CANDIDATES) {
    for (const p of b.paths) {
      if (!p) continue;
      try {
        if (fs.existsSync(p)) {
          installed.push({ name: b.name, path: p, proc: b.proc });
          break;
        }
      } catch {
        /* 权限之类的问题，继续找下一个 */
      }
    }
  }

  if (installed.length) {
    // 用户在设置里明确指定了优先浏览器
    if (prefer === 'edge' || prefer === 'chrome') {
      const want = prefer === 'edge' ? 'Edge' : 'Chrome';
      const hit = installed.find((b) => b.name === want);
      if (hit) return { name: hit.name, path: hit.path };
    }
    // 自动：正在运行的那个优先，其次候选表顺序（Edge 在前）
    const running = runningBrowserProcs();
    const live = installed.find((b) => running.has(b.proc));
    if (live) return { name: live.name, path: live.path };
    return { name: installed[0].name, path: installed[0].path };
  }

  // ③ Windows 注册表 App Paths（覆盖装在非默认盘的情况）
  const regProbe = [
    { name: 'Edge', key: 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe' },
    { name: 'Edge', key: 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe' },
    { name: 'Chrome', key: 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe' },
    { name: 'Chrome', key: 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe' },
  ];
  for (const { name, key } of regProbe) {
    try {
      const r = spawnSync('reg', ['query', key, '/ve'], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
      if (r.status !== 0) continue;
      // 输出形如：    (默认)    REG_SZ    C:\...\chrome.exe
      const m = /REG_SZ\s+(.+?)\s*$/m.exec(r.stdout || '');
      const p = m && m[1].trim().replace(/^"|"$/g, '');
      if (p && fs.existsSync(p)) return { name, path: p };
    } catch {
      /* 查不到就下一个 */
    }
  }

  return null;
}

/**
 * 挑一个「真的能写」的临时目录给浏览器 profile 用。
 *
 * 为什么不直接 os.tmpdir()：实测打包成 EXE（Node SEA）后，进程在部分 Windows
 * 环境下对 %TEMP% 下新建**顶层目录**会 EPERM（同样的路径普通 node 却写得进去）。
 * 用户装完之后第一次点「用浏览器登录」就会撞上，体验很差。
 * 所以这里挨个候选试一下，谁真能建目录+写文件就用谁 —— 比赌某一个路径稳。
 */
function pickWritableProfileDir(prefix) {
  const name = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const bases = [
    ['tmp', os.tmpdir()],
    ['localappdata', process.env.LOCALAPPDATA || ''],
    ['temp-user', process.env.TEMP || ''],
    ['appdata', process.env.APPDATA || ''],
    ['profile', process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Local', 'Temp') : ''],
  ];
  const tried = [];
  for (const [label, base] of bases) {
    if (!base) continue;
    const dir = path.join(base, name);
    try {
      fs.mkdirSync(dir, { recursive: true });
      // 光建目录不够 —— 有的环境目录能建但文件写不进去，必须实测一次
      const probe = path.join(dir, '.probe');
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
      return { ok: true, dir, base: label, tried };
    } catch (e) {
      tried.push({ base: label, dir, code: e.code || '', message: e.message });
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* 建了一半删不掉就算了 */
      }
    }
  }
  return { ok: false, tried };
}
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

/** 杀进程树（Chrome 会拉一堆子进程，必须整棵树） */
export function killTree(pid) {
  if (!pid) return;
  try {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10000 });
  } catch {
    /* 杀不掉就算了，下面删目录时会再试 */
  }
}

/**
 * 按临时 profile 路径找出真正持有浏览器的 pid（接管场景下启动器 pid 已经死了）。
 * 找不到返回 null —— 调用方不要因此报错，cleanup 里还有一道按路径兜底。
 */
export function findPidByProfile(profileDir) {
  if (!profileDir) return null;
  const tag = path.basename(profileDir);
  try {
    const r = spawnSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe' or Name='msedge.exe'\" | " +
          `Where-Object { $_.CommandLine -like '*${tag}*' -and $_.CommandLine -notlike '*--type=*' } | ` +
          'Select-Object -First 1 -ExpandProperty ProcessId',
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 10000 }
    );
    const n = Number((r.stdout || '').trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * 按临时 profile 路径清掉所有相关浏览器进程。
 *
 * 为什么需要：浏览器被单实例机制 / 版本切换接管时，真正持有窗口和端口的进程
 * 不是我们 spawn 的那个 pid，`killTree(myPid)` 打不到它。而 profile 路径是我们
 * 自己生成的随机目录，用它做筛子不可能误伤用户平时用的浏览器。
 *
 * @param {string} profileDir 绝对路径
 * @returns {number} 清掉的进程数
 */
export function killByProfile(profileDir) {
  if (!profileDir) return 0;
  const tag = path.basename(profileDir);
  try {
    const r = spawnSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe' or Name='msedge.exe'\" | " +
          `Where-Object { $_.CommandLine -like '*${tag}*' } | ` +
          'ForEach-Object { $_.ProcessId }',
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 12000 }
    );
    const pids = (r.stdout || '')
      .split(/\r?\n/)
      .map((s) => Number(s.trim()))
      .filter(Boolean);
    for (const pid of pids) {
      try {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 8000 });
      } catch {
        /* 单个杀不掉继续下一个 */
      }
    }
    return pids.length;
  } catch {
    return 0;
  }
}

/**
 * 同步睡一会儿。
 *
 * ★ 别用 `spawnSync('cmd', ['/c','timeout','/t','1',...])`（老实现就是这么写的）：
 *   实测在本机上 cmd 把 `/t` 当成非法参数直接报错退出，**只耗时 135ms 就返回**，
 *   于是删除重试的 6 次在不到 1 秒内全部跑完，Chrome 的句柄根本来不及释放，
 *   最后留下一个 20MB+ 的临时 profile。用 Node 自己的忙等反而可靠、也够便宜
 *   （这个函数只在收尾时调用，累计最多几十毫秒）。
 */
function sleepSync(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    /* 收尾期的极短忙等，不阻塞事件循环太久 */
  }
}

/**
 * 递归删临时 profile。
 * Windows 上 Chrome/Edge 刚退出时文件句柄可能还没释放，所以重试几次。
 * **删不掉不算失败**——只是留下一个临时目录，不能因为清理失败就说登录失败。
 */
export function removeProfile(dir, { tries = 6, delayMs = 400 } = {}) {
  for (let i = 0; i < tries; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return { ok: true, tries: i + 1, dir };
    } catch (e) {
      if (i === tries - 1) return { ok: false, tries: i + 1, dir, reason: e.message };
      sleepSync(delayMs);
    }
  }
  return { ok: false, tries, dir };
}

/**
 * 等 CDP 端口活过来，返回 /json/version。
 *
 * ★ 关键设计（别改回只看进程）：Windows 上 `spawn(browser.exe, …)` 出来的那个进程
 *   可能提前退出，而**真正的浏览器窗口由另一个进程接管、CDP 端口照样活着**。
 *   实测过的几种成因：Chrome/Edge 启动时做版本切换（旧二进制退出、新进程接管同一个
 *   profile）、浏览器单实例机制把请求转交给已经在跑的主进程。
 *   所以判定顺序必须是「**先看端口**，端口也不通且进程已退出，才判死」。
 *   老版本是 `if (isDead()) return 'devtools-exited'` 放在探测之前——只要启动器一退
 *   就立刻报「启动后立刻退出」，而用户眼前的窗口明明还在。
 *
 * @param {number} port
 * @param {object} o
 * @param {number} [o.timeoutMs]     总超时
 * @param {()=>boolean} [o.isDead]   进程是否已退出（**仅作参考，不单独定生死**）
 * @param {()=>number} [o.graceMs]   进程退出后再给端口多久宽限（默认 3000ms）
 */
export async function waitForCdp(port, { timeoutMs = 20000, isDead = () => false, graceMs = 3000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  /** 第一次观察到进程退出的时刻；null = 进程还没退 */
  let exitedAt = null;

  while (Date.now() < deadline) {
    // ① 永远先探端口——端口活着就说明浏览器还在，别的都不用管
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) {
        /**
         * 端口通了，但**此刻**进程是否已经退出？两种情况都算「被接管」：
         *   · 之前某一轮就观察到进程退出过（exitedAt !== null）
         *   · 这一轮才退，端口比进程先/同时就绪（isDead() 直接问一次）
         * 必须在这里补问一次，否则第一轮就端口就绪时会漏判 tookOver=false，
         * 调用方会以为 killTree(myPid) 能杀掉浏览器，结果留一个关不掉的窗口。
         */
        const deadNow = exitedAt !== null || isDead();
        return {
          ok: true,
          version: await r.json(),
          // 端口比进程活得久 → 说明发生了接管，调用方据此知道自己杀不到真正的浏览器
          tookOver: deadNow,
        };
      }
    } catch {
      /* 还没起来 */
    }

    // ② 端口不通时才看进程。进程退了给 graceMs 宽限，让接管进程有机会把端口接上
    if (isDead()) {
      if (exitedAt === null) exitedAt = Date.now();
      if (Date.now() - exitedAt > graceMs) {
        return { ok: false, reason: 'devtools-exited', exitedAt };
      }
    }

    await sleep(250);
  }
  return { ok: false, reason: 'timeout', exitedAt };
}

/** 找页面级 target（browser 级 ws 调不了 Page.*，必须页面级） */
async function waitForPage(port, { timeoutMs = 15000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) })).json();
      const p = (list || []).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (p) return { ok: true, page: p };
    } catch {
      /* retry */
    }
    await sleep(250);
  }
  return { ok: false, reason: 'no-page' };
}

/** 极简 CDP 客户端：就够读 cookie 用，不引库 */
function cdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  /** method -> handler，用于事件通知（CDP 里 id 为空的那些消息） */
  const eventHandlers = new Map();
  let seq = 0;
  let closed = false;

  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')), { once: true });
    setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 10000);
  });

  ws.addEventListener('message', (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (!msg.id) {
      // 事件通知：交给注册过的手（没有就丢掉）
      const h = msg.method && eventHandlers.get(msg.method);
      if (h) {
        try {
          h(msg.params || {});
        } catch {
          /* 监听器自己出错不往上抛 */
        }
      }
      return;
    }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(`${msg.error.message} (code ${msg.error.code})`));
    else p.resolve(msg.result);
  });

  ws.addEventListener('close', () => {
    closed = true;
    for (const [, p] of pending) p.reject(new Error('CDP 连接已关闭'));
    pending.clear();
  });

  return {
    ready,
    get closed() {
      return closed;
    },
    /** 注册 CDP 事件监听（目前只用于 Network.responseReceivedExtraInfo 这类通知） */
    on(method, handler) {
      eventHandlers.set(method, handler);
      return () => eventHandlers.delete(method);
    },
    send(method, params = {}, { timeoutMs = 15000 } = {}) {
      return new Promise((resolve, reject) => {
        if (closed) return reject(new Error('CDP 连接已关闭'));
        const id = ++seq;
        pending.set(id, { resolve, reject });
        try {
          ws.send(JSON.stringify({ id, method, params }));
        } catch (e) {
          pending.delete(id);
          return reject(e);
        }
        setTimeout(() => {
          if (pending.has(id)) {
            pending.delete(id);
            reject(new Error(`${method} 超时`));
          }
        }, timeoutMs);
      });
    },
    close() {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    },
  };
}

/** 从 cookie 数组里挑登录态 */
function pickLoginCookie(cookies) {
  const all = Array.isArray(cookies) ? cookies : [];
  const musicU = all.find((c) => c.name === 'MUSIC_U' && c.value);
  if (!musicU) return '';
  // 把同域下我们关心的几个字段一起带上（__csrf 之类），交给 normalizeCookie 过滤
  const wanted = new Set(['MUSIC_U', '__csrf', 'NMTID', 'MUSIC_A', '__remember_me']);
  const picked = all.filter((c) => wanted.has(c.name) && c.value).map((c) => `${c.name}=${c.value}`);
  return normalizeCookie(picked.join('; '));
}

/**
 * 开浏览器 → 等用户登录 → 读 cookie。
 *
 * @param {object} opts
 * @param {number} [opts.timeoutMs] 整体超时，默认 5 分钟
 * @param {number} [opts.intervalMs] 轮询间隔，默认 1500ms
 * @param {(e:object)=>void} [opts.onEvent] 状态回调（给前端/终端）
 * @param {()=>boolean} [opts.isCancelled] 外部取消信号（前端点了取消）
 * @param {'auto'|'edge'|'chrome'} [opts.prefer] 优先用哪个浏览器，默认 auto
 * @returns {Promise<{ok:boolean, cookie?:string, reason?:string, browser?:string, profileRemoved?:object}>}
 */
export async function loginViaBrowser(opts = {}) {
  const {
    timeoutMs = 5 * 60 * 1000,
    intervalMs = 1500,
    onEvent = () => {},
    isCancelled = () => false,
    prefer = 'auto',
  } = opts;

  const browser = findBrowser({ prefer });
  if (!browser) {
    return { ok: false, reason: 'no-browser', detail: '没找到 Edge 或 Chrome，请改用手动导入 Cookie' };
  }

  let port, profile, child, cdp;
  let myPid = null;

  /**
   * 收尾：关 CDP → 杀进程 → 删临时 profile。
   *
   * ★ 进程要杀两遍（老版本只杀 myPid，会留下关不掉的窗口）。
   *   `killTree(myPid)` 打的是我们 spawn 出来的那个启动器；如果浏览器被单实例机制
   *   或版本切换接管了，真正持着窗口和端口的**是另一个 pid**，我们根本没杀到它——
   *   用户眼前那个「明明没退出」的窗口就是它。所以后面再按临时 profile 路径扫一遍，
   *   把 --user-data-dir 指到这个目录的进程全清掉。profile 路径是我们随机生成的，
   *   不可能误伤用户自己的浏览器。
   */
  const cleanup = async () => {
    try {
      cdp?.close();
    } catch {
      /* ignore */
    }
    if (myPid) killTree(myPid);
    if (profile) killByProfile(profile);
    await sleep(800);
    const r = profile ? removeProfile(profile) : { ok: true, skipped: true };
    if (profile && !r.ok) console.warn(`[browser-login] 临时目录没删干净（不影响使用）：${profile} — ${r.reason}`);
    return r;
  };

  try {
    port = await freePort();
    const prof = pickWritableProfileDir('n163-login');
    if (!prof.ok) {
      return {
        ok: false,
        reason: 'no-writable-temp',
        detail:
          '找不到可写的临时目录来放浏览器配置（%TEMP%、%LOCALAPPDATA% 都写不进去）。' +
          '请改用「手动导入 Cookie」，或检查杀软是否拦截了临时目录写入。',
        tried: prof.tried,
      };
    }
    profile = prof.dir;

    const args = [
      // --app= 让窗口没有地址栏/标签栏，只有标题栏，观感接近系统登录弹窗
      `--app=${LOGIN_URL}`,
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-crash-reporter',
      '--disable-breakpad',
      '--disable-extensions',
      `--window-size=${APP_WINDOW.width},${APP_WINDOW.height}`,
      // 初值给个左上偏移，拿到 CDP 之后再用 setWindowBounds 精确居中
      '--window-position=200,120',
    ];

    onEvent({ type: 'launching', browser: browser.name, port });

    /**
     * ★ 必须捕获 stderr（别改回 'ignore'）。
     *   以前用 stdio:'ignore' 把浏览器真实报错全丢了，失败时只能猜「可能被杀软拦截」，
     *   用户看到这种猜测只会更懵。现在留最近 ~2000 字符，失败时拼进 detail。
     *   安全：stderr 里可能有路径/用户名，但**不会有 cookie 值**（cookie 是登录后运行时
     *   网络层的事，跟启动参数无关），红线不受影响。
     */
    let stderrTail = '';
    child = spawn(browser.path, args, { stdio: ['ignore', 'ignore', 'pipe'], detached: false });
    myPid = child.pid;
    try {
      child.stderr?.on('data', (b) => {
        // 只留尾部，避免长跑把内存吃掉
        stderrTail = (stderrTail + b.toString()).slice(-2000);
      });
    } catch {
      /* 拿不到 stderr 也不影响主流程 */
    }

    let exited = null;
    child.on('exit', (code, signal) => {
      exited = { code, signal };
    });
    child.on('error', (e) => {
      exited = { code: null, signal: null, error: e.message };
    });

    const ver = await waitForCdp(port, { timeoutMs: 20000, isDead: () => !!exited });
    if (!ver.ok) {
      // 把能拿到的真实现场拼进 detail，别再让用户猜
      const bits = [];
      if (exited) {
        bits.push(
          exited.error
            ? `进程启动失败：${exited.error}`
            : `进程退出码 ${exited.code}${exited.signal ? `（信号 ${exited.signal}）` : ''}`
        );
      } else {
        bits.push('进程仍在运行但调试端口没有响应');
      }
      bits.push(ver.reason === 'timeout' ? 'CDP 端口 20 秒未响应' : 'CDP 端口不可用');
      const err = stderrTail.trim();
      bits.push(err ? `浏览器输出：${err.slice(0, 600)}` : '（浏览器未输出错误信息）');
      return {
        ok: false,
        reason: 'browser-failed',
        detail: `${browser.name} 启动失败 —— ${bits.join('；')}。请改用「手动导入 Cookie」，或把这段信息反馈给开发者。`,
        browser: browser.name,
        stderr: err.slice(0, 2000),
        exitCode: exited?.code ?? null,
      };
    }
    onEvent({ type: 'browser-ready', browser: browser.name, version: ver.version?.Browser || '' });

    // 端口活着但启动器进程已退 → 说明浏览器被别的进程接管了（单实例机制/版本切换）。
    // 记下来，清理时要按 profile 路径去找真正的浏览器进程，否则会留下一个关不掉的窗口。
    /**
     * 端口活着但启动器进程已退 → 浏览器被别的进程接管了。
     * 这时 `myPid`（启动器）已经是个死 pid，`killTree(myPid)` 打不到真正的浏览器。
     * 所以立刻按 profile 路径把真正的 pid 找出来顶上去，后面 cancel / 关窗 / 超时
     * 三条路径都能杀干净，不会给用户留一个关不掉的登录窗。
     */
    const tookOver = !!ver.tookOver;
    if (tookOver) {
      const realPid = findPidByProfile(profile);
      if (realPid) {
        myPid = realPid;
        onEvent({ type: 'browser-takeover', browser: browser.name, pid: realPid });
      } else {
        // 找不到也不要紧，cleanup 里还会按 profile 再扫一次
        onEvent({ type: 'browser-takeover', browser: browser.name });
      }
    }

    const pg = await waitForPage(port);
    if (!pg.ok) {
      return { ok: false, reason: 'no-page', detail: '浏览器起来了但没拿到页面句柄，请重试或改用手动导入' };
    }

    cdp = cdpClient(pg.page.webSocketDebuggerUrl);
    await cdp.ready;

    // 先 enable 再操作（getAllCookies 本身不依赖，但 enable 之后更稳，也便于以后加事件）
    try {
      await cdp.send('Network.enable', {}, { timeoutMs: 8000 });
    } catch {
      /* 不致命 */
    }

    // 把 app 窗摆到屏幕正中（--window-position 只能给个大概，真正的居中得走 CDP）
    centerAppWindow(cdp, pg.page.id, APP_WINDOW).catch(() => {
      /* 居中失败不影响登录，窗口留在初始位置 */
    });

    onEvent({ type: 'waiting', message: `登录小窗已打开，请在里面登录网易云音乐` });

    const deadline = Date.now() + timeoutMs;
    let lastHad = false;
    /**
     * --app= 窗被关时浏览器是整体退出的（实测 1 秒内进程清零、端口关闭），
     * 等发现 exited 再去读 CDP 一定读不到。所以靠两件事兜底：
     *   1. 每轮读到有效登录态就存一份 lastCookie
     *   2. 监听登录接口返回的 set-cookie，一旦出现 MUSIC_U 就立刻插队读一次
     */
    let lastCookie = '';
    /** 网络层看到 MUSIC_U 被种下时置位，让轮询立刻插队读，不用等下一个 1.5s */
    let loginSignaled = false;

    cdp.on('Network.responseReceivedExtraInfo', (p) => {
      try {
        const h = p?.headers || {};
        const sc = h['set-cookie'] || h['Set-Cookie'];
        if (!sc) return;
        const text = Array.isArray(sc) ? sc.join('\n') : String(sc);
        // 只要见到登录接口在种 MUSIC_U，就认为「刚刚登录成功」，马上去读
        if (/(^|\n)\s*MUSIC_U\s*=/.test(text)) loginSignaled = true;
      } catch {
        /* 解析失败无所谓，还有轮询兜底 */
      }
    });

    while (Date.now() < deadline) {
      if (isCancelled()) {
        return { ok: false, reason: 'cancelled', browser: browser.name };
      }
      /**
       * ★ 只看 cdp.closed，**不要**再看 `exited`（这是老版本的一个真 bug）。
       *
       * 老版本这里写 `if (exited) { … return 'window-closed' }`：只要启动器进程一退，
       * 就立刻判定「用户把窗口关了」直接放弃——哪怕 CDP 还连着、窗口还好端端在屏幕上、
       * 用户正在里面输密码。这正是「报立刻退出但窗口没退出」的另一半成因。
       *
       * 可靠的判据只有一个：**WebSocket 断了**。窗口真关掉时进程树会散、ws 必然断；
       * 反过来说启动器退出完全不代表窗口没了。所以 `exited` 在这里仅作记录，不作判据。
       * （关窗前抢救 cookie 的逻辑保留在 cdp.closed 分支里，那才是真正需要抢救的时刻。）
       */
      if (cdp.closed) {
        if (lastCookie) {
          const rm = await cleanup();
          myPid = null;
          onEvent({ type: 'cookie-found', browser: browser.name, rescued: true });
          return { ok: true, cookie: lastCookie, browser: browser.name, profileRemoved: rm, rescued: true };
        }
        const snap = await snapshotBeforeClose(cdp, browser.name);
        if (snap.cookie) {
          const rm = await cleanup();
          myPid = null;
          return { ok: true, cookie: snap.cookie, browser: browser.name, profileRemoved: rm, rescued: true };
        }
        return { ok: false, reason: 'window-closed', browser: browser.name };
      }

      let cookies = [];
      try {
        const r = await cdp.send('Network.getAllCookies', {}, { timeoutMs: 8000 });
        cookies = r?.cookies || [];
      } catch (e) {
        // 单次读失败不算失败，下一轮再试
        onEvent({ type: 'poll-error', message: e.message });
        await sleep(intervalMs);
        continue;
      }

      const cookie = pickLoginCookie(cookies);
      if (cookie && hasLoginToken(cookie)) {
        lastCookie = cookie; // 先记下来，防止关窗动作恰好发生在读成功与清理之间
        onEvent({ type: 'cookie-found', browser: browser.name });
        const rm = await cleanup();
        myPid = null;
        return { ok: true, cookie, browser: browser.name, profileRemoved: rm };
      }

      // 每轮都报一次「还在等」，前端可以显示倒计时；不必每轮都推，节流一下
      if (!lastHad) {
        lastHad = true;
        onEvent({ type: 'waiting', message: `登录小窗已打开，请在里面登录网易云音乐` });
      }

      // 正常是等满一个间隔；但网络层一旦看到 MUSIC_U 被种下，立刻插队再读一次，
      // 这样用户点完「确认登录」到界面变绿几乎是无感的，不用等下一个 1.5 秒。
      loginSignaled = false;
      await sleepUntil(() => loginSignaled || isCancelled(), intervalMs);
    }

    return { ok: false, reason: 'timeout', browser: browser.name, detail: '等了 5 分钟没检测到登录' };
  } catch (e) {
    return { ok: false, reason: 'error', detail: e.message, browser: browser?.name || '' };
  } finally {
    // 成功路径里已经 cleanup 过了（myPid 置空后这里不会重复杀）；失败/超时路径在这里收尾
    if (myPid) {
      await cleanup();
    }
  }
}

/** 把 app 窗摆到主屏正中。拿不到窗口 id 或屏幕尺寸就静默放弃。 */
async function centerAppWindow(cdp, targetId, size) {
  try {
    // 1) 拿窗口 id
    const w = await cdp.send('Browser.getWindowForTarget', { targetId }, { timeoutMs: 5000 });
    const windowId = w?.windowId;
    if (!windowId) return;

    // 2) 拿主屏尺寸（Windows 上交给 PowerShell，跨进程读屏比引依赖划算）
    const r = spawnSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        'Add-Type -AssemblyName System.Windows.Forms;' +
          '$b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds;' +
          '"$($b.Width)x$($b.Height)"',
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 }
    );
    const m = /(\d+)\s*x\s*(\d+)/.exec(r.stdout || '');
    if (!m) return;
    const sw = Number(m[1]);
    const sh = Number(m[2]);
    if (!sw || !sh) return;

    // 3) 居中（尺寸也一并纠一次，--window-size 给的是外观尺寸，CDP 这边是含边框的）
    await cdp.send(
      'Browser.setWindowBounds',
      {
        windowId,
        bounds: {
          left: Math.max(0, Math.round((sw - size.width) / 2)),
          top: Math.max(0, Math.round((sh - size.height) / 2)),
          width: size.width,
          height: size.height,
          windowState: 'normal',
        },
      },
      { timeoutMs: 5000 }
    );
  } catch {
    /* 居中是可选的锦上添花，失败就留在初始位置 */
  }
}

/** 窗口被关时，尽量读最后一次 cookie —— 万一用户登录完直接关了窗口 */
async function snapshotBeforeClose(cdp, browserName) {
  try {
    if (!cdp || cdp.closed) return {};
    const r = await cdp.send('Network.getAllCookies', {}, { timeoutMs: 3000 });
    const cookie = pickLoginCookie(r?.cookies || []);
    if (cookie && hasLoginToken(cookie)) {
      return { cookie, browser: browserName, rescued: true };
    }
  } catch {
    /* ignore */
  }
  return {};
}
