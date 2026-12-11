// 自测：音乐目录历史记录的纯函数（去重 / 置顶 / 上限 / 归一匹配）。
// 所有路径动态构造，不写死用户名、盘符或具体目录。
import os from 'node:os';
import path from 'node:path';
import { normalizeRoot, sameRoot, pushRootHistory, removeRootFromHistory, MAX_ROOT_HISTORY } from '../lib/root-history.mjs';

let pass = 0;
let fail = 0;
const ok = (c, n, extra = '') => {
  if (c) {
    pass++;
    console.log(`  ✓ ${n}`);
  } else {
    fail++;
    console.log(`  ✗ ${n}${extra ? '  << ' + extra : ''}`);
  }
};

const HOME = os.homedir();
const MUSIC = path.join(HOME, 'Music');
const OTHER = path.join(os.tmpdir(), 'music-lib');
const THIRD = path.join(HOME, 'Documents', 'music-lib-2');

console.log('\n[RH1] normalizeRoot：斜杠 / 大小写 / 尾分隔符归一');
{
  ok(normalizeRoot('') === '' && normalizeRoot(null) === '', '空值归一为空串');
  ok(normalizeRoot(`${MUSIC}${path.sep}`) === normalizeRoot(MUSIC), '尾部斜杠不影响比较');
  ok(normalizeRoot(MUSIC.toLowerCase()) === normalizeRoot(MUSIC), '大小写不影响比较');
  ok(normalizeRoot(MUSIC.replace(/\\/g, '/')) === normalizeRoot(MUSIC), '斜杠方向不影响比较');
}

console.log('\n[RH2] sameRoot：归一后相等才算同一目录');
{
  ok(sameRoot(MUSIC, MUSIC), '同路径相等');
  ok(sameRoot(`${MUSIC}${path.sep}`, MUSIC.replace(/\\/g, '/').toLowerCase()), '不同写法视为同一目录');
  ok(!sameRoot(MUSIC, OTHER), '不同目录不相等');
  ok(!sameRoot('', ''), '两个空串不算同一目录');
}

console.log('\n[RH3] pushRootHistory：置顶 / 去重 / 上限');
{
  const hist = pushRootHistory([OTHER, THIRD], MUSIC);
  ok(hist[0] === MUSIC, '新目录置顶');
  ok(hist.includes(OTHER) && hist.includes(THIRD), '旧历史保留');
  ok(new Set(hist).size === hist.length, '无重复');

  const dup = pushRootHistory([MUSIC], MUSIC.toLowerCase());
  ok(dup.length === 1, '与历史同一目录时不重复插入');

  const variant = `${OTHER.toUpperCase().replace(/\\/g, '/')}/`;
  const vhist = pushRootHistory([MUSIC], variant);
  ok(vhist.length === 2 && vhist[0] === variant, '大小写/斜杠变体视为同一条，保留新写法置顶');

  const many = pushRootHistory(Array.from({ length: 15 }, (_, i) => path.join(HOME, 'Music', `old-${i}`)), MUSIC);
  ok(many.length === MAX_ROOT_HISTORY, `上限 ${MAX_ROOT_HISTORY} 条生效`);
  ok(many[0] === MUSIC, '截断后置顶项仍在');

  const cleaned = pushRootHistory([null, '', '   ', 123, OTHER], MUSIC);
  ok(cleaned.length === 2 && !cleaned.includes(''), '空/非法项被过滤');
}

console.log('\n[RH4] removeRootFromHistory：单条删除（归一匹配）');
{
  const hist = [MUSIC, OTHER, THIRD];
  const after = removeRootFromHistory(hist, OTHER.toUpperCase().replace(/\\/g, '/') + '/');
  ok(after.length === 2 && !after.some((x) => sameRoot(x, OTHER)), '变体写法也能删掉该项');
  ok(after.includes(MUSIC) && after.includes(THIRD), '其余项原样保留');
}

console.log(`\n${'='.repeat(60)}\n通过 ${pass} / 失败 ${fail}\n`);
process.exit(fail ? 1 : 0);
