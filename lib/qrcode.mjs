/**
 * qrcode.mjs — 极简 QR 码编码器（纯 JS，零依赖）
 *
 * 为什么自己写：网易云官方已经把二维码图片接口下线了
 *   GET /api/login/qrcode/client/getqrcode  →  {"code":404,"message":"接口未找到！"}
 * 所以扫码登录只能自己把 codekey 编成二维码。项目一直是零运行时依赖
 * （postject 都挪进 devDependencies 了），不能为了一个二维码去拉三方包。
 *
 * 实现范围：字节模式（byte mode）、纠错等级 M、版本 1–20 自动选择。
 * 网易云的登录二维码内容是
 *   http://music.163.com/login?codekey=<unikey>&chainId=v1_<sDeviceId>_web_login_<ms>
 * 约 159 字节，落在版本 9（M 级 180 字节）里，留有余量。
 *
 * 结构参考 ISO/IEC 18004。对外只暴露三个函数：
 *   encodeQR(text, opts)  → { version, size, ecLevel, modules }
 *   toSvg(text, opts)     → SVG 字符串
 *   toTerminal(text, opts)→ 终端里可直接打印的字符串（半块字符）
 */

// ── GF(256) ──────────────────────────────────────────────────
// 本原多项式 0x11D，生成元 α=2。QR 的 Reed-Solomon 都在这上面算。

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

/** 生成多项式 g(x)=∏(x-α^i)，i=0..n-1；返回最高次在前的系数 */
function rsGenPoly(n) {
  let g = [1];
  for (let i = 0; i < n; i++) {
    const a = GF_EXP[i];
    const next = new Array(g.length + 1).fill(0);
    next[0] = g[0];
    for (let j = 1; j < g.length; j++) next[j] = g[j] ^ gfMul(g[j - 1], a);
    next[g.length] = gfMul(g[g.length - 1], a);
    g = next;
  }
  return g;
}

/** 对 data 求 n 个纠错码字（data·x^n mod g(x) 的余式） */
function rsEncode(data, n) {
  const g = rsGenPoly(n);
  const buf = new Uint8Array(data.length + n);
  buf.set(data, 0);
  for (let i = 0; i < data.length; i++) {
    const coef = buf[i];
    if (coef === 0) continue;
    // g[0] 恒为 1，所以 buf[i] 自己会被消成 0，不必回写
    for (let j = 1; j < g.length; j++) buf[i + j] ^= gfMul(g[j], coef);
  }
  return buf.slice(data.length);
}

// ── 版本 / 分块表（纠错等级 M） ───────────────────────────────
// 每项 [每块纠错码字数, 组1块数, 组1数据码字数, 组2块数, 组2数据码字数]
// 组2 的数据码字数恒比组1 多 1，这是 QR 规范的分块方式。
const BLOCKS_M = {
  1: [10, 1, 16, 0, 0],
  2: [16, 1, 28, 0, 0],
  3: [26, 1, 44, 0, 0],
  4: [18, 2, 32, 0, 0],
  5: [24, 2, 43, 0, 0],
  6: [16, 4, 27, 0, 0],
  7: [18, 4, 31, 0, 0],
  8: [22, 2, 38, 2, 39],
  9: [22, 3, 36, 2, 37],
  10: [26, 4, 43, 1, 44],
  11: [30, 1, 50, 4, 51],
  12: [22, 6, 36, 2, 37],
  13: [22, 8, 37, 1, 38],
  14: [24, 4, 40, 5, 41],
  15: [24, 5, 41, 5, 42],
  16: [28, 4, 45, 5, 46],
  17: [28, 4, 46, 5, 47],
  18: [26, 6, 43, 4, 44],
  19: [26, 8, 44, 4, 45],
  20: [26, 4, 41, 12, 42],
};

// 各版本码字总数（与纠错等级无关，用来校验上面的表没写错）
const TOTAL_CODEWORDS = {
  1: 26, 2: 44, 3: 70, 4: 100, 5: 134, 6: 172, 7: 196, 8: 242, 9: 292, 10: 346,
  11: 404, 12: 466, 13: 532, 14: 581, 15: 655, 16: 733, 17: 815, 18: 901, 19: 991, 20: 1085,
};

// 校正图形中心坐标
const ALIGN_CENTERS = {
  1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34],
  7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
  11: [6, 30, 54], 12: [6, 32, 58], 13: [6, 34, 62], 14: [6, 26, 46, 66],
  15: [6, 26, 48, 70], 16: [6, 26, 50, 74], 17: [6, 30, 54, 78],
  18: [6, 30, 56, 82], 19: [6, 30, 58, 86], 20: [6, 34, 62, 90],
};

/** 该版本、该等级下的数据码字总数 */
function dataCodewords(version) {
  const [, g1, d1, g2, d2] = BLOCKS_M[version];
  return g1 * d1 + g2 * d2;
}

/** 字节模式能装多少字节（4 位模式 + 计数字段 + 数据） */
function byteCapacity(version) {
  const countBits = version <= 9 ? 8 : 16;
  return Math.floor((dataCodewords(version) * 8 - 4 - countBits) / 8);
}

function pickVersion(byteLen) {
  for (let v = 1; v <= 20; v++) {
    if (byteCapacity(v) >= byteLen) return v;
  }
  throw new Error(`内容过长（${byteLen} 字节），超过版本 20-M 的容量 ${byteCapacity(20)} 字节`);
}

// ── BCH：格式信息 / 版本信息 ─────────────────────────────────

/** 15 位格式信息：5 位数据（2 位等级 + 3 位掩码）→ BCH(15,5)，再异或 0x5412 */
function formatBits(ecBits, mask) {
  const data = (ecBits << 3) | mask;
  let d = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((d >>> i) & 1) d ^= 0x537 << (i - 10);
  }
  return ((data << 10) | d) ^ 0x5412;
}

/** 18 位版本信息（版本 ≥7 才有）：6 位版本 → BCH(18,6) */
function versionBits(version) {
  let d = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((d >>> i) & 1) d ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | d;
}

// ── 数据编码 ─────────────────────────────────────────────────

/** 按字节模式生成完整的码字序列（数据 + 纠错，已交织） */
function buildCodewords(bytes, version) {
  const totalData = dataCodewords(version);
  const countBits = version <= 9 ? 8 : 16;

  // 比特流：模式 0100 + 字符计数 + 数据
  const bits = [];
  const push = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  push(0b0100, 4);
  push(bytes.length, countBits);
  for (const b of bytes) push(b, 8);

  // 结束符：最多 4 个 0，但不超过容量
  const capBits = totalData * 8;
  const term = Math.min(4, capBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  // 补齐到字节边界
  while (bits.length % 8 !== 0) bits.push(0);

  // 转成码字
  const dataWords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    dataWords.push(v);
  }
  // 填充码字 0xEC / 0x11 交替，直到填满
  const PAD = [0xec, 0x11];
  for (let i = 0; dataWords.length < totalData; i++) dataWords.push(PAD[i % 2]);

  // 分块 + 算纠错
  const [ecPerBlock, g1, d1, g2, d2] = BLOCKS_M[version];
  const blocks = [];
  let off = 0;
  for (let i = 0; i < g1; i++) {
    const d = Uint8Array.from(dataWords.slice(off, off + d1));
    off += d1;
    blocks.push({ data: d, ec: rsEncode(d, ecPerBlock) });
  }
  for (let i = 0; i < g2; i++) {
    const d = Uint8Array.from(dataWords.slice(off, off + d2));
    off += d2;
    blocks.push({ data: d, ec: rsEncode(d, ecPerBlock) });
  }

  // 交织：先按列取所有块的数据码字，再按列取所有块的纠错码字
  const out = [];
  const maxData = Math.max(d1, d2);
  for (let i = 0; i < maxData; i++) {
    for (const b of blocks) if (i < b.data.length) out.push(b.data[i]);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const b of blocks) out.push(b.ec[i]);
  }
  return out;
}

// ── 矩阵构建 ─────────────────────────────────────────────────

function makeGrid(size, fill) {
  return Array.from({ length: size }, () => new Array(size).fill(fill));
}

/** 画定位图形（三个角）+ 分隔符 */
function placeFinders(mod, fn, size) {
  const draw = (r0, c0) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = r0 + r;
        const cc = c0 + c;
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
        const inRing = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const dark = inRing && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
        mod[rr][cc] = dark ? 1 : 0;
        fn[rr][cc] = true;
      }
    }
  };
  draw(0, 0);
  draw(0, size - 7);
  draw(size - 7, 0);
}

/** 定时图形：第 6 行 / 第 6 列交替 */
function placeTiming(mod, fn, size) {
  for (let i = 8; i < size - 8; i++) {
    const v = i % 2 === 0 ? 1 : 0;
    if (!fn[6][i]) {
      mod[6][i] = v;
      fn[6][i] = true;
    }
    if (!fn[i][6]) {
      mod[i][6] = v;
      fn[i][6] = true;
    }
  }
}

/** 校正图形 */
function placeAlignments(mod, fn, version, size) {
  const centers = ALIGN_CENTERS[version] || [];
  for (const r of centers) {
    for (const c of centers) {
      // 与定位图形重叠的三个位置跳过
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const rr = r + dr;
          const cc = c + dc;
          if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          mod[rr][cc] = dark ? 1 : 0;
          fn[rr][cc] = true;
        }
      }
    }
  }
}

/** 预留格式信息 / 版本信息区域（先占位，掩码选定后回填） */
function reserveInfoAreas(fn, version, size) {
  // 格式信息：左上角两条 + 左下/右上各一条
  for (let i = 0; i < 9; i++) {
    if (!fn[8][i]) fn[8][i] = true;
    if (!fn[i][8]) fn[i][8] = true;
  }
  for (let i = 0; i < 8; i++) {
    fn[8][size - 1 - i] = true;
    fn[size - 1 - i][8] = true;
  }
  // 固定的深色模块
  fn[size - 8][8] = true;
  // 版本信息（版本 ≥7）
  if (version >= 7) {
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 3; j++) {
        fn[size - 11 + j][i] = true;
        fn[i][size - 11 + j] = true;
      }
    }
  }
}

/** 按之字形把码字铺进矩阵 */
function placeData(mod, fn, codewords, size) {
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  const bitAt = (i) => (i < totalBits ? (codewords[i >> 3] >> (7 - (i & 7))) & 1 : 0);

  let up = true;
  for (let col = size - 1; col > 0; col -= 2) {
    // 第 6 列是定时图形，整列跳过
    if (col === 6) col = 5;
    for (let k = 0; k < size; k++) {
      const row = up ? size - 1 - k : k;
      for (let d = 0; d < 2; d++) {
        const c = col - d;
        if (c < 0) continue;
        if (fn[row][c]) continue;
        mod[row][c] = bitAt(bitIdx++);
      }
    }
    up = !up;
  }
}

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function applyMask(mod, fn, size, mask) {
  const f = MASKS[mask];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!fn[r][c] && f(r, c)) mod[r][c] ^= 1;
    }
  }
}

/** 回填格式信息（两份：左上 一份，左下+右上 一份） */
function drawFormat(mod, size, ecBits, mask) {
  const bits = formatBits(ecBits, mask);
  const bit = (i) => (bits >>> i) & 1;

  // 第一份：沿第 8 列向上（bit0..5），再拐到第 8 行向左（bit9..14）
  for (let i = 0; i <= 5; i++) mod[i][8] = bit(i);
  mod[7][8] = bit(6);
  mod[8][8] = bit(7);
  mod[8][7] = bit(8);
  for (let i = 9; i <= 14; i++) mod[8][14 - i] = bit(i);

  // 第二份：第 8 行右侧（bit0..7），第 8 列底部（bit8..14）
  for (let i = 0; i <= 7; i++) mod[8][size - 1 - i] = bit(i);
  for (let i = 8; i <= 14; i++) mod[size - 15 + i][8] = bit(i);

  // 固定深色模块
  mod[size - 8][8] = 1;
}

/** 版本信息（版本 ≥7） */
function drawVersion(mod, size, version) {
  if (version < 7) return;
  const bits = versionBits(version);
  for (let i = 0; i < 18; i++) {
    const v = (bits >>> i) & 1;
    const a = Math.floor(i / 3);
    const b = i % 3;
    mod[size - 11 + b][a] = v;
    mod[a][size - 11 + b] = v;
  }
}

/** 掩码评分（四条规则，分越低越好） */
function penalty(mod, size) {
  let score = 0;

  // 规则 1：同色连续 5 个以上
  for (let i = 0; i < size; i++) {
    for (const horizontal of [true, false]) {
      let run = 1;
      let prev = horizontal ? mod[i][0] : mod[0][i];
      for (let j = 1; j < size; j++) {
        const cur = horizontal ? mod[i][j] : mod[j][i];
        if (cur === prev) {
          run++;
        } else {
          if (run >= 5) score += 3 + (run - 5);
          prev = cur;
          run = 1;
        }
      }
      if (run >= 5) score += 3 + (run - 5);
    }
  }

  // 规则 2：2x2 同色块
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = mod[r][c];
      if (v === mod[r][c + 1] && v === mod[r + 1][c] && v === mod[r + 1][c + 1]) score += 3;
    }
  }

  // 规则 3：类似定位图形的 1:1:3:1:1 序列
  const P1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const P2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  const match = (get, start) => {
    let a = true;
    let b = true;
    for (let k = 0; k < 11; k++) {
      const v = get(start + k);
      if (v !== P1[k]) a = false;
      if (v !== P2[k]) b = false;
      if (!a && !b) return 0;
    }
    return (a ? 1 : 0) + (b ? 1 : 0);
  };
  for (let i = 0; i < size; i++) {
    for (let j = 0; j <= size - 11; j++) {
      score += 40 * match((k) => mod[i][k], j);
      score += 40 * match((k) => mod[k][i], j);
    }
  }

  // 规则 4：深浅比例偏离 50%
  let dark = 0;
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) dark += mod[r][c];
  const ratio = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(ratio - 50) / 5) * 10;

  return score;
}

// ── 对外接口 ─────────────────────────────────────────────────

/**
 * 把文本编成 QR 矩阵。
 * @param {string} text
 * @param {{ecLevel?: 'M'}} [opts]
 * @returns {{version:number,size:number,ecLevel:string,modules:number[][]}}
 */
export function encodeQR(text, opts = {}) {
  const ecLevel = opts.ecLevel || 'M';
  if (ecLevel !== 'M') throw new Error(`qrcode: 只实现了纠错等级 M，收到 ${ecLevel}`);

  const bytes = new TextEncoder().encode(String(text));
  const version = pickVersion(bytes.length);
  const size = version * 4 + 17;
  const ecBits = 0b00; // 等级 M 的 2 位指示符

  const codewords = buildCodewords(bytes, version);

  // 结构自检：码字总数必须和规范一致，否则说明分块表写错了
  const expect = TOTAL_CODEWORDS[version];
  if (codewords.length !== expect) {
    throw new Error(`qrcode: 版本 ${version} 码字数 ${codewords.length} != 规范 ${expect}`);
  }

  const mod = makeGrid(size, 0);
  const fn = makeGrid(size, false);

  placeFinders(mod, fn, size);
  placeTiming(mod, fn, size);
  placeAlignments(mod, fn, version, size);
  reserveInfoAreas(fn, version, size);
  placeData(mod, fn, codewords, size);

  // 逐掩码试算，挑惩罚分最低的
  let best = null;
  let bestScore = Infinity;
  let bestMask = 0;
  for (let mask = 0; mask < 8; mask++) {
    const trial = mod.map((row) => row.slice());
    applyMask(trial, fn, size, mask);
    drawFormat(trial, size, ecBits, mask);
    drawVersion(trial, size, version);
    const s = penalty(trial, size);
    if (s < bestScore) {
      bestScore = s;
      bestMask = mask;
      best = trial;
    }
  }

  return { version, size, ecLevel, mask: bestMask, penalty: bestScore, modules: best };
}

/**
 * 生成 SVG 字符串。
 * @param {string} text
 * @param {{scale?:number, margin?:number, dark?:string, light?:string, ecLevel?:'M'}} [opts]
 */
export function toSvg(text, opts = {}) {
  const { scale = 8, margin = 4, dark = '#000000', light = '#ffffff' } = opts;
  const qr = encodeQR(text, opts);
  const dim = (qr.size + margin * 2) * scale;

  // 用一条 path 画所有深色模块，比每格一个 <rect> 小得多
  let d = '';
  for (let r = 0; r < qr.size; r++) {
    for (let c = 0; c < qr.size; c++) {
      if (!qr.modules[r][c]) continue;
      const x = (c + margin) * scale;
      const y = (r + margin) * scale;
      d += `M${x} ${y}h${scale}v${scale}h-${scale}z`;
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${dim}" height="${dim}" ` +
    `viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges">` +
    `<rect width="${dim}" height="${dim}" fill="${light}"/>` +
    `<path d="${d}" fill="${dark}"/></svg>`
  );
}

/**
 * 终端里打印用：用上下半块字符，一行画两行模块。
 * 白底黑块 → 前景黑、背景白；深色终端下也能扫。
 */
export function toTerminal(text, opts = {}) {
  const { margin = 2, ecLevel = 'M' } = opts;
  const qr = encodeQR(text, { ecLevel });
  const size = qr.size + margin * 2;
  const at = (r, c) => {
    const rr = r - margin;
    const cc = c - margin;
    if (rr < 0 || rr >= qr.size || cc < 0 || cc >= qr.size) return 0;
    return qr.modules[rr][cc];
  };

  // 用「上半块 ▀」一个字符表示上下两个模块：
  //   前景色 = 上面那个模块，背景色 = 下面那个模块。
  // 这样纵向分辨率翻倍、字符之间没有缝隙，扫码器容易识别。
  // 转义码只在颜色切换时才发一次，避免每个格子都包一层 \x1b[...m（那样行宽翻几倍、
  // 有些终端会把码点撑变形，反而扫不出来）。
  const DARK_FG = '\x1b[30m'; // 黑字（上面是深色模块）
  const LIGHT_FG = '\x1b[97m'; // 白字（上面是浅色模块）
  const DARK_BG = '\x1b[40m';
  const LIGHT_BG = '\x1b[107m';
  const RESET = '\x1b[0m';

  const lines = [];
  for (let r = 0; r < size; r += 2) {
    let line = '';
    let curFg = null;
    let curBg = null;
    for (let c = 0; c < size; c++) {
      const top = at(r, c);
      const bottom = r + 1 < size ? at(r + 1, c) : 0;
      const fg = top ? DARK_FG : LIGHT_FG;
      const bg = bottom ? DARK_BG : LIGHT_BG;
      if (fg !== curFg) {
        line += fg;
        curFg = fg;
      }
      if (bg !== curBg) {
        line += bg;
        curBg = bg;
      }
      line += '▀';
    }
    lines.push(line + RESET);
  }
  return lines.join('\n');
}

/** 供自测用：返回编码器的内部表，方便断言表没写错 */
export const _internal = { BLOCKS_M, TOTAL_CODEWORDS, ALIGN_CENTERS, dataCodewords, byteCapacity, formatBits, versionBits, rsGenPoly, rsEncode };
