/**
 * records-source.js — 决定列表该显示「匹配报告」还是「扫描结果」。
 *
 * 背景 bug：老代码 loadRecords() 只有 /api/report 请求**抛错**（404）才回落到
 * /api/scan-result。可扫描后、点「匹配」之前，报告文件往往还在——是一份旧的、
 * 甚至是空的报告，接口正常返回 200，于是 try 分支走完，state.records = []，
 * 用户看到「提示行说扫到 75 首，上面列表却是空的」。
 *
 * 这里把「哪个数据源有效」做成纯函数，前端和 Node 单测共用同一套判断，
 * 避免修完又靠猜。规则（按优先级）：
 *   1. report 没有记录（空/缺失）        → 用扫描结果
 *   2. report.root 与 scan.root 对不上   → 用扫描结果（过期数据）
 *   3. report.generatedAt 比 scan 旧     → 用扫描结果（过期数据）
 *   4. 其余情况                          → 用 report（匹配后的正常结果）
 *
 * 注意 report 被判过期时必须返回 null，不能把旧报告留在 state.report 里——
 * 否则「写入 / 校验」按钮会误开，用户可能拿一份过期报告去改文件标签。
 */

/** Windows 路径归一化：斜杠统一、去尾部分隔符、忽略大小写 */
const normRoot = (s) =>
  String(s ?? '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();

/** 无效时间返回 0；比较时只有两边都有效才判新旧 */
const timeOf = (s) => {
  if (!s) return 0;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
};

/**
 * report 是否比 scan 更新、可以拿来显示。
 * 纯函数，不碰 DOM、不发请求。
 */
export function shouldPreferReport(report, scan) {
  if (!report || !Array.isArray(report.records) || report.records.length === 0) return false;

  // root 对不上 = 上次在别的目录跑出来的报告，明显过期
  if (scan?.root && report.root && normRoot(scan.root) !== normRoot(report.root)) return false;

  // 同一目录但报告比扫描还早 = 扫描之后还没重新匹配，报告是旧的
  if (scan?.generatedAt && report.generatedAt) {
    const rt = timeOf(report.generatedAt);
    const st = timeOf(scan.generatedAt);
    if (rt && st && rt < st) return false;
  }

  return true;
}

/** 把扫描记录伪装成列表记录（未匹配状态），保持原有字段映射 */
export function scanToRecords(scan) {
  return (scan?.records || []).map((r) => ({
    file: r.file,
    format: r.format,
    localTitle: r.title,
    localArtist: r.artist,
    localAlbum: r.album,
    localDurationMs: r.durationMs,
    hasKey: r.hasKey,
    key163: r.key163,
    confidence: null,
    auto: false,
    best: null,
    top: [],
    unscanned: true,
  }));
}

/**
 * 一次算出列表要用什么。
 * @returns {{mode:'report'|'scan'|'empty', report:object|null, scan:object|null, records:Array}}
 */
export function pickRecordSource(report, scan) {
  const useReport = shouldPreferReport(report, scan);
  const records = useReport ? report.records : scanToRecords(scan);
  return {
    mode: useReport ? 'report' : records.length ? 'scan' : 'empty',
    // 过期报告必须丢弃，否则「写入 / 校验」按钮会拿它去操作文件
    report: useReport ? report : null,
    scan: scan ?? null,
    records,
  };
}
