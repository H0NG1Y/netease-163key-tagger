// 自测：登录凭证（cookie.json）的读写/权限/清理，以及「凭据绝不外泄」这条硬约束。
//
// 这里刻意**不联网**：登录流程本身的网络部分由 lib/login.mjs 负责，
// 断网环境下跑测试不该失败。需要真登录的验证另做（见 README 与 issue）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CREDENTIAL_FIELDS,
  credentialPath,
  hasLoginToken,
  normalizeCookie,
  cookieValue,
  readCredential,
  writeCredential,
  clearCredential,
  maskCookie,
  findLeakedCookie,
  tightenAcl,
} from '../lib/credential.mjs';
import { toSvg, toTerminal, encodeQR } from '../lib/qrcode.mjs';
import { QR_STATUS, BLOCKED_CODES, isBlocked, importCookie } from '../lib/login.mjs';
import { findBrowser, removeProfile, killTree } from '../lib/browser-login.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SCRATCH = path.join(ROOT, 'out', 'scratch-login');
fs.rmSync(SCRATCH, { recursive: true, force: true });
fs.mkdirSync(SCRATCH, { recursive: true });

let pass = 0;
let fail = 0;
const ok = (c, n, extra = '') => {
  if (c) {
    pass++;
    console.log(`  \u2713 ${n}`);
  } else {
    fail++;
    console.log(`  \u2717 ${n}${extra ? '  << ' + extra : ''}`);
  }
};

const SAMPLE_COOKIE =
  'MUSIC_U=00ABCDEF1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef; __csrf=deadbeefcafe1234; NMTID=00Oxyz_abc-123; MUSIC_A=AAABBBCCC; __remember_me=true';

// ── [L1] cookie 解析 ─────────────────────────────────────────

console.log('\n[L1] cookie 解析与规范化');
ok(hasLoginToken(SAMPLE_COOKIE), '含 MUSIC_U 的串判定为已登录');
ok(!hasLoginToken('__csrf=abc'), '不含 MUSIC_U 判定为未登录');
ok(!hasLoginToken(''), '空串判定为未登录');
ok(!hasLoginToken('XMUSIC_U=abc'), 'XMUSIC_U 不算（前缀必须是字段边界）');
ok(hasLoginToken('a=1; MUSIC_U=zzz'), '分号后的 MUSIC_U 也能认出来');

const norm = normalizeCookie(SAMPLE_COOKIE);
ok(
  CREDENTIAL_FIELDS.every((f) => norm.includes(`${f}=`) || !SAMPLE_COOKIE.includes(`${f}=`)),
  '规范化后保留了全部白名单字段',
);
ok(!norm.includes('__remember_me') || CREDENTIAL_FIELDS.includes('__remember_me'), '只留白名单字段');

// 白名单外的字段必须被丢掉，否则会把无用的追踪 cookie 也一起存盘
const withJunk = normalizeCookie('MUSIC_U=abc; tracking_id=should_be_dropped; __csrf=def');
ok(!withJunk.includes('tracking_id'), '白名单外的字段被丢弃');

// Set-Cookie 数组形式（803 时响应头就是这种形状）
const fromArray = normalizeCookie(['MUSIC_U=abc123; Path=/; Domain=.music.163.com', '__csrf=xyz; Path=/']);
ok(fromArray.includes('MUSIC_U=abc123') && fromArray.includes('__csrf=xyz'), '能解析 Set-Cookie 数组');
ok(!fromArray.includes('Path=') && !fromArray.includes('Domain='), 'Set-Cookie 属性不会被当成 cookie 值');

ok(cookieValue('a=1; MUSIC_U=hello; b=2', 'MUSIC_U') === 'hello', 'cookieValue 取值正确');
ok(cookieValue('a=1', 'MUSIC_U') === '', '取不存在的字段返回空串');

const masked = maskCookie(SAMPLE_COOKIE);
ok(masked !== SAMPLE_COOKIE, 'maskCookie 确实打码了');
ok(!masked.includes('ABCDEF1234567890'), 'maskCookie 不泄露中段');
ok(masked.includes('MUSIC_U='), 'maskCookie 保留了字段名，便于人确认');

// ── [L2] 落盘往返 ────────────────────────────────────────────

console.log('\n[L2] 凭证文件读写往返');
const DATA = path.join(SCRATCH, 'data');
fs.mkdirSync(DATA, { recursive: true });

ok(readCredential(DATA) === null, '目录里没有 cookie.json 时返回 null（不抛错）');

const info = writeCredential(DATA, {
  cookie: SAMPLE_COOKIE,
  nickname: '测试用户',
  userId: 12345678,
  avatarUrl: 'https://p1.music.126.net/xxx.jpg',
});
ok(fs.existsSync(info.path), `写入了 ${path.basename(info.path)}`);
ok(info.path === credentialPath(DATA), '落盘路径 = credentialPath(DATA)');
ok(info.bytes > 0, `文件非空（${info.bytes} 字节）`);

const back = readCredential(DATA);
ok(back !== null, '能读回凭证');
ok(back.cookie === normalizeCookie(SAMPLE_COOKIE), '读回的 cookie 与写入的一致（经过规范化）');
ok(back.nickname === '测试用户', '昵称往返正确');
ok(back.userId === 12345678, 'userId 往返正确');
ok(back.avatarUrl.includes('p1.music.126.net'), '头像地址往返正确');
ok(typeof back.savedAt === 'string' && back.savedAt.length > 0, '带 savedAt 时间戳');

// 磁盘上的原文里不该出现白名单外的字段
const raw = fs.readFileSync(info.path, 'utf8');
ok(!raw.includes('tracking_id'), '磁盘上也没有白名单外字段');

// 覆盖写：第二次写入应该整体替换，而不是追加
writeCredential(DATA, { cookie: 'MUSIC_U=newtoken', nickname: '新用户', userId: 1 });
const back2 = readCredential(DATA);
ok(back2.cookie === 'MUSIC_U=newtoken', '覆盖写生效（不是追加）');
ok(back2.nickname === '新用户', '覆盖写更新了昵称');

// 坏文件不能让程序崩
fs.writeFileSync(credentialPath(DATA), '{ 这不是 JSON');
ok(readCredential(DATA) === null, '损坏的 cookie.json 返回 null（不抛错）');

fs.writeFileSync(credentialPath(DATA), JSON.stringify({ nickname: 'x' }));
ok(readCredential(DATA) === null, '没有 MUSIC_U 的 cookie.json 视为未登录');

// ── [L3] 权限收紧 ────────────────────────────────────────────

console.log('\n[L3] 文件权限收紧');
writeCredential(DATA, { cookie: 'MUSIC_U=aclprobe', nickname: 'acl' });
const aclPath = credentialPath(DATA);
const acl = tightenAcl(aclPath);
ok(typeof acl === 'object' && typeof acl.ok === 'boolean', 'tightenAcl 返回结构化结果');
if (process.platform === 'win32') {
  ok(acl.method === 'icacls', `Windows 上用 icacls（实际 ${acl.method}）`);
  // icacls 可能因为没有管理员权限失败，这里只断言「没抛异常且给出了方法」
  ok(acl.detail.length > 0, '给出了执行详情，便于排查');
} else {
  const mode = fs.statSync(aclPath).mode & 0o777;
  ok(mode === 0o600, `POSIX 下权限为 600（实际 ${mode.toString(8)}）`);
}

// ── [L4] 清理 ────────────────────────────────────────────────

console.log('\n[L4] 退出登录（清理凭证）');
const cleared = clearCredential(DATA);
ok(cleared.removed === true, '删除了 cookie.json');
ok(!fs.existsSync(credentialPath(DATA)), '文件确实不存在了');
ok(readCredential(DATA) === null, '清理后读到 null');
const cleared2 = clearCredential(DATA);
ok(cleared2.removed === false, '重复清理是幂等的（不报错）');

// ── [L5] 凭据外泄检测 ────────────────────────────────────────

console.log('\n[L5] 凭据不得出现在报告/日志里');
writeCredential(DATA, { cookie: SAMPLE_COOKIE, nickname: 'leak' });
const secret = cookieValue(SAMPLE_COOKIE, 'MUSIC_U');
ok(secret.length > 20, '取到完整的 MUSIC_U 用于比对');

const cleanReport = JSON.stringify({
  root: 'C:/Music',
  total: 3,
  records: [{ file: 'a.mp3', musicId: 123, score: 0.95 }],
});
ok(findLeakedCookie(cleanReport, SAMPLE_COOKIE) === null, '正常报告里没有凭据');

const dirtyReport = JSON.stringify({ note: `debug cookie: ${SAMPLE_COOKIE}` });
ok(findLeakedCookie(dirtyReport, SAMPLE_COOKIE) !== null, '能检出报告里混入的凭据');

// 打码后的串不应该被误报
ok(findLeakedCookie(maskCookie(SAMPLE_COOKIE), SAMPLE_COOKIE) === null, '打码后的串不算泄露');

// 只泄露 MUSIC_U 一段也要能抓到
ok(findLeakedCookie(`value=${secret}`, SAMPLE_COOKIE) !== null, '只泄露 MUSIC_U 也能检出');

// 空 cookie 时永远不报（避免误伤）
ok(findLeakedCookie(cleanReport, '') === null, '没有凭据时不误报');

// ── [L6] 二维码编码器 ────────────────────────────────────────

console.log('\n[L6] 二维码编码器');
const QR_URL = 'https://music.163.com/login?codekey=88c883bb-ed9b-4c1d-ad14-b2fbbcafc145&chainId=v1_932A0FA10FF6E3CA69DE6AE107C68CEAC69D981729F939B01520_web_login_1796964960528';
const q = encodeQR(QR_URL);
ok(q.modules.length === q.size, '模块矩阵是 size×size');
ok(q.size === 17 + 4 * q.version, `尺寸 = 17+4×version（v${q.version} → ${q.size}）`);
ok(q.version >= 1 && q.version <= 20, `版本在 1..20 内（${q.version}）`);
ok(q.mask >= 0 && q.mask < 8, `掩码编号合法（${q.mask}）`);
// 三个定位图案的左上角必须是深色
ok(q.modules[0][0] === 1, '左上定位图案角点是深色');
ok(q.modules[0][q.size - 1] === 1, '右上定位图案角点是深色');
ok(q.modules[q.size - 1][0] === 1, '左下定位图案角点是深色');
// 时序图案（第 6 行/列）交替
let timingOk = true;
for (let i = 8; i < q.size - 8; i++) {
  const expect = i % 2 === 0 ? 1 : 0;
  if (q.modules[6][i] !== expect) timingOk = false;
}
ok(timingOk, '水平时序图案交替正确');

const svg = toSvg('HELLO', { scale: 4, margin: 2 });
ok(svg.startsWith('<svg'), 'toSvg 输出 SVG');
ok(svg.includes('viewBox'), 'SVG 带 viewBox');
ok(!svg.includes('<script'), 'SVG 里没有脚本（不会引入 XSS）');

const term = toTerminal('HELLO', { margin: 1 });
ok(typeof term === 'string' && term.split('\n').length > 5, 'toTerminal 输出多行');
ok(/[█▀▄]/.test(term), '终端二维码用了方块字符');

// 不同内容 → 不同矩阵
const qa = encodeQR('AAA');
const qb = encodeQR('BBB');
ok(JSON.stringify(qa.modules) !== JSON.stringify(qb.modules), '不同内容生成不同矩阵');

// 同一个内容必须稳定（同样的输入两次编码结果一致）
ok(JSON.stringify(encodeQR(QR_URL).modules) === JSON.stringify(encodeQR(QR_URL).modules), '同样内容编码结果稳定');

// 超长内容应该报错而不是静默截断
let tooLong = false;
try {
  encodeQR('x'.repeat(2000));
} catch {
  tooLong = true;
}
ok(tooLong, '超出容量时报错（不静默截断）');

// ── [L7] 未登录时行为不变 ────────────────────────────────────

console.log('\n[L7] 未登录 = 匿名，行为不降级');
const EMPTY_DATA = path.join(SCRATCH, 'data-empty');
fs.mkdirSync(EMPTY_DATA, { recursive: true });
ok(readCredential(EMPTY_DATA) === null, '干净目录读不到凭证');
// 这里断言的是「读不到时返回 null 而不是抛异常」——调用方据此保持匿名，
// 与登录功能上线前的行为完全一致。
ok((() => {
  try {
    readCredential(EMPTY_DATA);
    return true;
  } catch {
    return false;
  }
})(), '没有凭证时不抛异常（调用方可以静默保持匿名）');

// ── [L8] 风控码识别 ─────────────────────────────────────────
// 8821 是实测遇到的（网易云「安全环境风险」+ 行为验证码）。
// 这条约束的意义：风控码绝不能落进 'unknown'，否则前端既不报错也不前进，
// 用户会卡在「已扫码，请确认」那一屏干等——这正是这次 bug 的现场。
console.log('\n[L8] 风控码识别');

ok(QR_STATUS[8821] === 'blocked', '8821 映射到 blocked（不再是 unknown）');
ok(QR_STATUS[-462] === 'blocked', '-462 映射到 blocked');
ok(QR_STATUS[8810] === 'blocked', '8810 映射到 blocked');
ok(QR_STATUS[400] === 'blocked', '400 映射到 blocked');
// 正常码不能被误伤
ok(QR_STATUS[800] === 'expired', '800 仍是 expired（没被风控映射覆盖）');
ok(QR_STATUS[801] === 'waiting', '801 仍是 waiting');
ok(QR_STATUS[802] === 'scanned', '802 仍是 scanned');
ok(QR_STATUS[803] === 'confirmed', '803 仍是 confirmed');
ok(QR_STATUS[9999] === undefined, '未登记的码仍是 undefined（由调用方兜底成 unknown）');

ok(BLOCKED_CODES[8821].includes('风险'), 'BLOCKED_CODES 给出人能看懂的原因');
ok(typeof BLOCKED_CODES[-462] === 'string' && BLOCKED_CODES[-462].length > 0, '-462 也有原因文案');
ok(isBlocked({ status: 'blocked', code: 8821 }), 'isBlocked 认得风控记录');
ok(!isBlocked({ status: 'scanned', code: 802 }), 'isBlocked 不会把 802 当风控');
ok(!isBlocked(null), 'isBlocked 对 null 安全');

// ── [L9] 手动导入：输入清洗（不联网部分）─────────────────────
console.log('\n[L9] 手动导入的输入清洗');

// importCookie 会先清洗再校验；没有 MUSIC_U 时不发网络请求，直接返回
const importNoToken = await importCookie('__csrf=abc; NMTID=xyz');
ok(importNoToken.ok === false, '没有 MUSIC_U 时导入失败');
ok(importNoToken.needsLoginToken === true, '并标记 needsLoginToken（前端据此提示「粘错了」）');
ok(/MUSIC_U/.test(importNoToken.reason || ''), '失败原因里点明了缺 MUSIC_U');

const importEmpty = await importCookie('');
ok(importEmpty.ok === false && importEmpty.needsLoginToken !== true, '空输入失败且不误报缺 token');
ok(await (async () => {
  const r = await importCookie('   ');
  return r.ok === false;
})(), '纯空白也算空输入');

// 「Cookie: MUSIC_U=...」这种整行粘贴要能被剥掉前缀——用超短超时让它走网络失败，
// 但断言点在「它认出了 MUSIC_U 并进入了网络校验阶段」，而不是 needsLoginToken。
const importPrefixed = await importCookie('Cookie: MUSIC_U=deadbeefdeadbeefdeadbeef', { timeoutMs: 1 });
ok(importPrefixed.needsLoginToken !== true, '剥离 “Cookie:” 前缀后认得出 MUSIC_U');

// 带引号的粘贴同理
const importQuoted = await importCookie('"MUSIC_U=deadbeefdeadbeefdeadbeef"', { timeoutMs: 1 });
ok(importQuoted.needsLoginToken !== true, '剥离首尾引号后认得出 MUSIC_U');

// 关键安全断言：失败的返回里不得把清洗后的 cookie 回给前端之外的任何地方
ok(importNoToken.cookie === undefined, '缺 token 时不返回 cookie 字段');

// ── [L10] 浏览器登录模块（不真开浏览器，只验纯函数与契约） ──
console.log('\n[L10] 浏览器登录');

// findBrowser：Windows 上要么找到 Chrome/Edge，要么明确返回 null（不能抛）
const browser = findBrowser();
ok(browser === null || (typeof browser.name === 'string' && typeof browser.path === 'string'), 'findBrowser 返回 null 或 {name,path}');
if (browser) {
  ok(fs.existsSync(browser.path), `findBrowser 给的路径真实存在：${browser.path}`);
  ok(['Chrome', 'Edge'].includes(browser.name), `浏览器名在白名单内：${browser.name}`);
}

// removeProfile：删一个真实存在的目录要能删掉
const fakeProfile = path.join(SCRATCH, 'fake-profile');
fs.mkdirSync(fakeProfile, { recursive: true });
fs.writeFileSync(path.join(fakeProfile, 'x.txt'), 'hello');
const rmRes = removeProfile(fakeProfile);
ok(rmRes.ok === true, 'removeProfile 能删掉目录');
ok(!fs.existsSync(fakeProfile), '删除后目录确实不在了');

// removeProfile：删不存在的目录也要 ok（force 语义，幂等）
const rmAgain = removeProfile(fakeProfile);
ok(rmAgain.ok === true, 'removeProfile 对不存在的目录是幂等的');

// killTree：传 0/null 不能炸（用户可能没点登录就关弹层）
let killSafe = true;
try {
  killTree(null);
  killTree(0);
  killTree(undefined);
} catch {
  killSafe = false;
}
ok(killSafe, 'killTree 收到空 pid 不抛异常');

// 契约：loginViaBrowser 在没浏览器时必须优雅失败，不能抛
// （这里只验「函数存在且可调用」的形状，真调用会开窗口，交给 probe 做）
const bl = await import('../lib/browser-login.mjs');
ok(typeof bl.loginViaBrowser === 'function', 'loginViaBrowser 已导出');
ok(bl.loginViaBrowser.length <= 1, 'loginViaBrowser 只有一个可选参数对象');

// ── [L9] 「启动器 exit ≠ 浏览器死了」——这条是防回归的关键 ──────────
//
// 背景 bug：老版本 waitForCdp 里是
//     if (isDead()) return { ok:false, reason:'devtools-exited' };
// 放在探端口**之前**，于是只要 spawn 出来的启动器进程一退就立刻报
// 「启动后立刻退出了」，可用户眼前的窗口明明还在。
// 正确顺序必须是「先探端口，端口也不通且进程已退才判死」。
//
// 这里起一个真实 HTTP 服务冒充 CDP 端口（只回 /json/version），
// 用 isDead() 恒为 true 来模拟「启动器已经退出」，验证：
//   ① 端口活着 → 必须返回 ok:true，而不是 devtools-exited
//   ② 端口活着 → 必须带 tookOver:true，让调用方知道杀不到真正的浏览器
//   ③ 端口不活 + 进程已退 → 才允许判 devtools-exited
console.log('\n[L9] 启动器退出但 CDP 仍活着，不能误判');

const http = await import('node:http');
ok(typeof bl.waitForCdp === 'function', 'waitForCdp 已导出（可被单测锁住判定顺序）');

// ① 起一个假的 CDP 端口
const fakeCdp = http.createServer((req, res) => {
  if (req.url === '/json/version') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ Browser: 'FakeChromium/999.0' }));
  } else {
    res.writeHead(404);
    res.end();
  }
});
const fakePort = await new Promise((resolve) => {
  fakeCdp.listen(0, '127.0.0.1', () => resolve(fakeCdp.address().port));
});

// 情形 1：进程「已退出」（isDead 恒 true），但端口活着 → 必须成功
const deadButAlive = await bl.waitForCdp(fakePort, {
  timeoutMs: 5000,
  isDead: () => true,
  graceMs: 3000,
});
ok(deadButAlive.ok === true, '进程已退出但 CDP 端口活着 → 仍判成功（不误报 devtools-exited）');
ok(deadButAlive.version?.Browser === 'FakeChromium/999.0', '成功时带回 /json/version 内容');
ok(deadButAlive.tookOver === true, '标记 tookOver:true（端口比进程活得久，说明被接管）');

// 情形 2：进程没退、端口活着 → 正常成功，且 tookOver 必须是 false
const aliveNormal = await bl.waitForCdp(fakePort, { timeoutMs: 5000, isDead: () => false });
ok(aliveNormal.ok === true, '进程存活 + 端口活着 → 正常成功');
ok(aliveNormal.tookOver === false, '正常路径不标 tookOver');

await new Promise((r) => fakeCdp.close(r));

// 情形 3：端口不通 + 进程已退 → 才允许判死
const deadPort = await new Promise((resolve) => {
  const s = http.createServer();
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});
const t3 = Date.now();
const deadRes = await bl.waitForCdp(deadPort, { timeoutMs: 8000, isDead: () => true, graceMs: 500 });
const t3Cost = Date.now() - t3;
ok(deadRes.ok === false && deadRes.reason === 'devtools-exited', '端口不通 + 进程已退 → 判 devtools-exited');
// 关键：不能立刻判死，要给接管进程留宽限；但也不该拖到总超时
ok(t3Cost >= 500, `exit 后仍给了宽限期（实测 ${t3Cost}ms ≥ 500ms），不会一退就判死`);
ok(t3Cost < 6000, `宽限期过后及时收工（实测 ${t3Cost}ms），不会干等到总超时`);

// 情形 4：端口不通 + 进程还活着 → 应该是 timeout，不是 devtools-exited
const t4 = Date.now();
const timeoutRes = await bl.waitForCdp(deadPort, { timeoutMs: 1200, isDead: () => false });
ok(timeoutRes.ok === false && timeoutRes.reason === 'timeout', '端口不通但进程活着 → 报 timeout（不是 exited）');
ok(Date.now() - t4 >= 1000, '确实等满了超时时间才放弃');

// 契约：findBrowser 支持 prefer，且返回的 name 只能是 Edge/Chrome
const fbAuto = bl.findBrowser();
const fbEdge = bl.findBrowser({ prefer: 'edge' });
const fbChrome = bl.findBrowser({ prefer: 'chrome' });
ok(fbAuto === null || ['Edge', 'Chrome'].includes(fbAuto.name), 'findBrowser() 只返回 Edge 或 Chrome');
ok(fbEdge === null || fbEdge.name === 'Edge', 'prefer:edge 只返回 Edge（没装则 null）');
ok(fbChrome === null || fbChrome.name === 'Chrome', 'prefer:chrome 只返回 Chrome（没装则 null）');
if (fbEdge && fbChrome) {
  ok(
    fbEdge.path !== fbChrome.path,
    '两个浏览器路径不同（没有把 Edge 和 Chrome 搞混）'
  );
}
ok(typeof bl.killByProfile === 'function', 'killByProfile 已导出（接管场景下靠它清掉真窗口）');

// 清理临时目录
fs.rmSync(SCRATCH, { recursive: true, force: true });

console.log(`\n${'='.repeat(60)}\n通过 ${pass} / 失败 ${fail}\n`);
process.exit(fail ? 1 : 0);
