// 自测：扫描后列表显示哪个数据源。
// 用户现场：报告是旧的空报告（系统音乐夹, 08:21），
// 扫描结果是另一个目录的 75 首（08:22），提示行有数字、列表空白。
// 路径全部动态构造，换机器跑测试也成立。
// 这里直接测前端用的同一个纯函数（web/records-source.js），不依赖浏览器/DOM。
import { shouldPreferReport, scanToRecords, pickRecordSource } from '../web/records-source.js';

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

import os from 'node:os';
import path from 'node:path';
const OLD_ROOT = path.join(os.homedir(), 'Music');
const SCAN_ROOT = path.join(os.tmpdir(), 'fake-cloudmusic');
const OLD_TIME = '2026-12-11T08:21:06.687Z';
const SCAN_TIME = '2026-12-11T08:22:30.636Z';

const makeScanRecord = (i) => ({
  file: `song-${i}.mp3`,
  format: 'mp3',
  title: `标题${i}`,
  artist: `歌手${i}`,
  album: `专辑${i}`,
  durationMs: 200000 + i,
  hasKey: false,
  key163: '',
});
const makeScan = (n = 75, overrides = {}) => ({
  root: SCAN_ROOT,
  generatedAt: SCAN_TIME,
  count: n,
  fmtCount: { mp3: n },
  records: Array.from({ length: n }, (_, i) => makeScanRecord(i)),
  ...overrides,
});
const makeReport = (n, overrides = {}) => ({
  root: OLD_ROOT,
  generatedAt: OLD_TIME,
  total: n,
  auto: n,
  review: 0,
  records: Array.from({ length: n }, (_, i) => ({
    file: `old-${i}.mp3`,
    localTitle: `旧标题${i}`,
    best: { name: `旧匹配${i}`, artists: [], id: i },
  })),
  ...overrides,
});

console.log('\n[R1] 用户现场复现：空的旧报告 + 75 首扫描结果');
{
  const scan = makeScan(75);
  const emptyReport = makeReport(0);
  const picked = pickRecordSource(emptyReport, scan);
  ok(picked.mode === 'scan', 'mode 必须是 scan，不能是 report/empty');
  ok(picked.records.length === 75, `列表拿到 75 首（实际 ${picked.records.length}）`);
  ok(picked.report === null, '过期/空报告必须丢掉，别让「写入」按钮拿它去改文件');
  ok(picked.records[0].file === 'song-0.mp3', '显示的是新扫描的文件，不是旧报告的');
  ok(picked.records[0].localTitle === '标题0', '扫描结果字段映射正确（title → localTitle）');
  ok(picked.records[0].unscanned === true && picked.records[0].best === null, '未匹配状态标记正确');
}

console.log('\n[R2] 回归：匹配后的正常报告必须优先');
{
  const scan = makeScan(75);
  const report = makeReport(3);
  // 同目录、报告更新
  report.root = SCAN_ROOT;
  report.generatedAt = '2026-12-11T08:23:10.000Z';
  const picked = pickRecordSource(report, scan);
  ok(picked.mode === 'report', 'mode 必须是 report');
  ok(picked.records.length === 3, '显示的是报告的 3 条匹配结果，不是扫描的 75 条');
  ok(picked.records[0].file === 'old-0.mp3', '内容取自报告');
  ok(picked.report === report, '报告保留，写入/校验按钮可用');
}

console.log('\n[R3] 过期判据：root 不一致 / 时间更早');
{
  const scan = makeScan(2);
  ok(!shouldPreferReport(makeReport(2), scan), 'root 不同 → 报告过期，不用');
  ok(
    !shouldPreferReport(makeReport(2, { root: SCAN_ROOT, generatedAt: OLD_TIME }), scan),
    '同目录但报告比扫描早 → 报告过期，不用'
  );
  ok(
    shouldPreferReport(makeReport(2, { root: SCAN_ROOT, generatedAt: '2026-12-11T08:24:00.000Z' }), scan),
    '同目录且报告更新 → 用报告'
  );
}

console.log('\n[R4] Windows 路径比较：斜杠 / 大小写 / 尾部分隔符');
{
  const variant = `${SCAN_ROOT.toUpperCase().replace(/\\/g, '/')}/`;
  const scan = makeScan(1, { root: variant });
  const report = makeReport(1, { root: SCAN_ROOT.toLowerCase().replace(/\\/g, '/'), generatedAt: SCAN_TIME });
  ok(shouldPreferReport(report, scan), '同一路径的大小写/斜杠/尾分隔符变体视为同一目录');
}

console.log('\n[R5] 两个接口都失败 / 都没数据 → 空列表，不报错');
{
  const picked = pickRecordSource(null, null);
  ok(picked.mode === 'empty', 'mode 是 empty');
  ok(picked.records.length === 0, '列表为空');
  ok(picked.report === null && picked.scan === null, 'state 不会拿到 undefined');
  ok(scanToRecords(null).length === 0, 'scanToRecords(null) 不抛错');
}

console.log('\n[R6] 报告缺失 records 字段（比如中途生成的残缺文件）');
{
  const picked = pickRecordSource({ root: SCAN_ROOT, generatedAt: SCAN_TIME }, makeScan(4));
  ok(picked.mode === 'scan' && picked.records.length === 4, '残缺报告被忽略，用扫描结果');
}

console.log(`\n${'='.repeat(60)}\n通过 ${pass} / 失败 ${fail}\n`);
process.exit(fail ? 1 : 0);
