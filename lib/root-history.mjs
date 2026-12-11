// 音乐目录历史记录的纯函数（Node 端 + 单测共用）。
// 规则：比较时忽略大小写、统一斜杠、去尾部斜杠；新路径置顶；去重；上限 10 条。
// 刻意不依赖 node:path，方便在任何环境里单测（Windows 盘符/UNC 都当普通字符串处理）。

export const MAX_ROOT_HISTORY = 10;

/** 归一用于比较的路径：反斜杠→正斜杠、去尾部斜杠、小写。空值返回 ''。 */
export function normalizeRoot(p) {
  return String(p ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/** 两个路径是否指向同一个目录（归一后比较）。任一为空视为不相等。 */
export function sameRoot(a, b) {
  const na = normalizeRoot(a);
  const nb = normalizeRoot(b);
  return !!na && na === nb;
}

/**
 * 把 root 插入历史最前：过滤空项、按下划线后去重、置顶、截断到 max。
 * 保留首次出现时的原始写法（不改写用户输入的路径大小写/斜杠）。
 */
export function pushRootHistory(history, root, max = MAX_ROOT_HISTORY) {
  const out = [];
  const seen = new Set();
  const add = (val) => {
    if (typeof val !== 'string') return;
    const v = val.trim();
    if (!v) return;
    const n = normalizeRoot(v);
    if (!n || seen.has(n)) return;
    seen.add(n);
    out.push(v);
  };
  add(root); // 新选的置顶
  for (const item of Array.isArray(history) ? history : []) add(item);
  return out.slice(0, Math.max(0, max));
}

/** 从历史里删掉与 target 相同的目录（归一匹配）；其余原样保留。 */
export function removeRootFromHistory(history, target) {
  return (Array.isArray(history) ? history : []).filter((x) => typeof x === 'string' && x.trim() && !sameRoot(x, target));
}
