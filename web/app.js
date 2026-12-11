// 前端逻辑：无框架、无构建。所有重活都在 apply.mjs 子进程里，这里只负责展示与转发。
import { pickRecordSource } from './records-source.js';

const $ = (id) => document.getElementById(id);

const state = {
  config: {},
  report: null,
  scan: null,
  job: { status: 'idle' },
  verify: null,
  records: [],
  filter: 'all',
  filterText: '',
  current: null,
  pickedId: null,
  login: null,
};

// ── 小工具 ────────────────────────────────────────────────

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const fmtDur = (ms) => (Number.isFinite(ms) && ms > 0 ? (ms / 1000).toFixed(1) : '—');
const fmtDelta = (ms) => (Number.isFinite(ms) ? (ms / 1000).toFixed(1) : '—');
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function log(line) {
  const el = $('log');
  el.textContent += `${line}\n`;
  el.scrollTop = el.scrollHeight;
}

// 报告里 artists / album 的形状不统一（候选里是字符串，best 里是对象），统一在这里收口
const artistNames = (a) =>
  (Array.isArray(a) ? a : [])
    .map((x) => (typeof x === 'string' ? x : x?.name))
    .filter(Boolean)
    .join(' / ');
const albumName = (a) => (typeof a === 'string' ? a : a?.name) || '';

function statusOf(r) {
  if (r.onDisk === 'match') return { cls: 'b-done', label: '已写入' };
  if (r.onDisk === 'differs') return { cls: 'b-ugc', label: '待重写' };
  if (r.manual) return { cls: 'b-manual', label: '手动' };
  if (!r.key163) return { cls: 'b-none', label: '未生成' };
  if (r.ugc) return { cls: 'b-ugc', label: 'UGC可疑' };
  if (r.durationMismatch) return { cls: 'b-dur', label: '时长不符' };
  if (r.auto) return { cls: 'b-auto', label: '自动' };
  if (r.confidence === 'medium') return { cls: 'b-review', label: '待复核' };
  return { cls: 'b-low', label: '低置信' };
}

// ── 数据加载 ──────────────────────────────────────────────

async function loadState() {
  const s = await api('/api/state');
  state.config = s.config;
  state.job = s.job;
  renderPaths();
  return s;
}

async function loadRecords() {
  // 两个接口都取回来再决定用哪个：扫完还没匹配时，报告接口会正常返回一份
  // 空的/过期的报告（200，不是抛错），只看 try/catch 会把新扫到的文件全吞掉。
  // 接口本身失败不能让整页空白，退化成「只有那一份」继续走。
  let rep = null;
  let scan = null;
  const results = await Promise.allSettled([api('/api/report'), api('/api/scan-result')]);
  if (results[0].status === 'fulfilled') rep = results[0].value;
  if (results[1].status === 'fulfilled') scan = results[1].value;

  const picked = pickRecordSource(rep, scan);
  state.report = picked.report;
  state.scan = picked.scan;
  state.records = picked.records;
  render();
}

function renderPaths() {
  const c = state.config;
  const parts = [];
  parts.push(c.root ? `音乐目录 ${c.root}` : '未设置音乐目录');
  if (c.downloadRoot) parts.push(`下载目录 ${c.downloadRoot}`);
  $('paths').textContent = parts.join('   ·   ');
}

// 「可以被 apply 写进去」的判据，和服务端/CLI 是同一套：
// 有 key、不是 UGC 冒充、时长对得上，且要么自动要么被手动指定。
const isReady = (r) => !!r.key163 && !r.ugc && !r.durationMismatch && (r.manual || r.auto);
const needsReview = (r) => !isReady(r);

function visibleRecords() {
  const t = state.filterText.trim().toLowerCase();
  return state.records.filter((r) => {
    if (state.filter === 'auto' && !isReady(r)) return false;
    if (state.filter === 'review' && !needsReview(r)) return false;
    if (state.filter === 'manual' && !r.manual) return false;
    if (state.filter === 'nokey' && r.key163) return false;
    if (t) {
      const hay = [r.file, r.localTitle, r.localArtist, r.localAlbum, r.best?.name, (r.best?.artists || []).map((a) => a.name).join('/')]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(t)) return false;
    }
    return true;
  });
}

function render() {
  const rows = state.records;
  const written = rows.filter((r) => r.onDisk === 'match').length;
  const canWrite = rows.filter((r) => isReady(r) && r.onDisk !== 'match').length;
  const review = rows.filter(needsReview).length;

  $('summary').textContent = rows.length
    ? `共 ${rows.length} 首 · 已写入 ${written} · 待写入 ${canWrite} · 待复核 ${review}`
    : '还没有数据';

  $('btn-match').disabled = !state.records.length || state.job.status === 'running';
  $('btn-apply').disabled = !state.report || state.job.status === 'running';
  $('btn-verify').disabled = !state.report || state.job.status === 'running';

  const list = visibleRecords();
  const tbody = $('tbody');
  if (!list.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty">${
      state.records.length ? '没有符合筛选条件的记录' : '先点「① 扫描目录」'
    }</td></tr>`;
    return;
  }

  tbody.innerHTML = list
    .map((r) => {
      const st = statusOf(r);
      const delta = r.durationDeltaMs;
      const dcls = delta == null ? '' : delta > 5000 ? 'bad' : delta <= 2000 ? 'good' : '';
      const al = r.best ? albumName(r.best.album) : '';
      const hit = r.best
        ? `<div class="hitname">${esc(r.best.name)}</div>
           <div class="hitmeta">${esc(artistNames(r.best.artists))}${al ? ` · ${esc(al)}` : ''} · id ${esc(
             r.best.id,
           )} · 分数 ${esc(r.best.score)}</div>`
        : '<span class="mono">—</span>';
      return `<tr data-file="${esc(r.file)}">
        <td><span class="fmt">${esc(r.format || '?')}</span><span class="fname">${esc(r.file)}</span></td>
        <td><div>${esc(r.localArtist || '?')} - ${esc(r.localTitle || '?')}</div>
            <div class="hitmeta">${esc(r.localAlbum || '无专辑')}${r.hasKey || r.key163 ? ' · 已有 key' : ''}</div></td>
        <td class="delta">${fmtDur(r.localDurationMs)}s</td>
        <td><span class="badge ${st.cls}">${st.label}</span></td>
        <td>${hit}</td>
        <td>
          <button class="btn sm" data-act="review">复核</button>
          <button class="btn ghost sm" data-act="play">试听</button>
        </td>
      </tr>`;
    })
    .join('');

  tbody.querySelectorAll('button[data-act]').forEach((b) => {
    b.addEventListener('click', (e) => {
      const tr = b.closest('tr');
      const rec = state.records.find((x) => x.file === tr.dataset.file);
      if (!rec) return;
      if (b.dataset.act === 'review') openDrawer(rec);
      else {
        $('dw-audio').src = `/api/audio?file=${encodeURIComponent(rec.file)}`;
        $('dw-audio').play().catch(() => {});
      }
    });
  });
}

// ── 任务 ──────────────────────────────────────────────────

const OP_NAME = { scan: '扫描', match: '匹配', apply: '写入', verify: '校验' };

function setJob(job) {
  state.job = job || { status: 'idle' };
  const running = state.job.status === 'running' || state.job.status === 'cancelling';
  $('jobbar').hidden = !state.job.status || state.job.status === 'idle' || state.job.status === 'done';
  if (!state.job.status || state.job.status === 'idle') {
    render();
    return;
  }
  $('job-op').textContent = OP_NAME[state.job.op] || state.job.op;
  $('job-bar').style.width = '0%';
  render();
}

function onProgress(evt) {
  if (!evt) return;
  const total = evt.total || 0;
  const done = evt.done || 0;
  if (total > 0 && done >= 0) $('job-bar').style.width = `${Math.min(100, Math.round((done / total) * 100))}%`;

  if (evt.kind === 'start') {
    log(`▶ 开始${OP_NAME[evt.op] || evt.op}：${total} 个目标`);
    $('jobbar').hidden = false;
  } else if (evt.kind === 'progress') {
    if (evt.op === 'match') {
      const hit = evt.bestName ? `${evt.bestArtists?.join('/') || '?'} - ${evt.bestName}` : '(无候选)';
      log(`  [${evt.flag}] ${evt.file}  →  ${hit}${evt.durationDeltaMs != null ? `  Δ${fmtDelta(evt.durationDeltaMs)}s` : ''}`);
    } else {
      log(`  ${evt.file || ''} ${evt.status ? `[${evt.status}]` : ''}`);
    }
  } else if (evt.kind === 'done') {
    log(`✔ ${OP_NAME[evt.op] || evt.op}结束：${JSON.stringify(evt.tally || evt.counts || { total: evt.total, auto: evt.auto })}`);
    if (evt.op === 'verify' && evt.problems?.length) for (const p of evt.problems) log(`  ❌ ${p}`);
    $('job-bar').style.width = '100%';
  }
}

async function startOp(op) {
  try {
    if (op === 'apply') {
      const ready = state.records.filter(isReady);
      const pending = ready.filter((r) => r.onDisk !== 'match');
      const wantMeta = $('opt-meta').checked;
      const wantCover = $('opt-cover').checked;
      let extra = '';
      if (wantMeta || wantCover) {
        extra =
          `\n\n⚠️ 同时会改写文件里的元数据：\n` +
          `   · 标题 / 歌手 / 专辑  → 换成云端匹配到的\n` +
          (wantCover ? `   · 专辑封面 → 换成云端封面（会联网下载，文件体积会变化）\n` : '') +
          `   音频数据一字节都不会动。`;
      }
      const yes = confirm(
        `报告里可写入 ${ready.length} 个文件，其中 ${pending.length} 个还没写/内容不一致。\n\n` +
          `确定 = 实际写入\n取消 = 先 dry-run 预览，不改任何文件` +
          extra,
      );
      $('log').textContent = '';
      await api('/api/apply', { method: 'POST', body: { write: yes, meta: wantMeta || wantCover, cover: wantCover } });
      return;
    }
    if (op === 'scan') $('log').textContent = '';
    await api(`/api/${op}`, { method: 'POST', body: op === 'scan' ? undefined : {} });
  } catch (e) {
    log(`❌ ${e.message}`);
    alert(e.message);
  }
}

// ── 复核抽屉 ──────────────────────────────────────────────

function openDrawer(rec) {
  state.current = rec;
  state.pickedId = rec.manual?.id ?? rec.best?.id ?? rec.top?.[0]?.id ?? null;
  $('drawer').hidden = false;
  $('dw-title').textContent = rec.file;
  $('dw-sub').textContent = `${rec.format || '?'} · ${rec.size ? (rec.size / 1048576).toFixed(1) + ' MB' : ''}`;
  $('dw-local').innerHTML = `
    <div><b>${esc(rec.localArtist || '?')} — ${esc(rec.localTitle || '?')}</b></div>
    <div>专辑：${esc(rec.localAlbum || '—')}　时长：${fmtDur(rec.localDurationMs)}s　码率：${
      rec.bitrate ? Math.round(rec.bitrate / 1000) + 'k' : '—'
    }</div>
    <div class="mono">解析查询：${esc((rec.queries || []).map((q) => `${q.q}(${q.n})`).join(' / ') || '—')}</div>`;
  const a = $('dw-audio');
  a.src = `/api/audio?file=${encodeURIComponent(rec.file)}`;
  $('dw-kw').value = (rec.queries?.[0]?.q || `${rec.localTitle || ''} ${rec.localArtist || ''}`).trim();
  $('dw-clear').disabled = !rec.manual;
  renderCands(rec.top || [], rec);
}

/** 时长容差：与 lib/match.mjs 的 DURATION_TOLERANCE_MS 保持一致（仅用于配色，不参与判定） */
const DUR_TOL_MS = 5000;

function durClass(delta) {
  const a = Math.abs(delta);
  if (a <= 2000) return 'd-ok';
  if (a <= DUR_TOL_MS) return 'd-warn';
  return 'd-bad';
}

/** 封面用 div 背景图：加载失败自动落到灰底，不会留下破图图标 */
function coverHtml(c) {
  const pic = c.picUrl || c.albumPic;
  if (!pic) return '<div class="cover ph">—</div>';
  const small = pic + (pic.includes('?') ? '&' : '?') + 'param=88y88';
  return `<div class="cover" style="background-image:url('${esc(small)}')"></div>`;
}

/** 搜索结果排序完全由服务端决定（复用 lib/match.mjs 的权威打分）。
 *  前端不再自行排序 —— 曾经试过「按 |Δ时长| 升序」，结果把翻唱排到了原唱前面
 *  （实测翻唱差 0.7s、真原唱 185924 差 1.5s），属于在 UI 层重新引入已解决过的陷阱。 */
function renderCands(cands, rec) {
  const box = $('dw-cands');
  const known = Number.isFinite(rec?.localDurationMs);
  const ordered = cands;
  $('dw-candmeta').textContent = ordered.length ? `${ordered.length} 条候选` : '没有候选';
  if (!ordered.length) {
    box.innerHTML = `<div class="empty" style="padding:24px 0">没有候选。换个关键词，或直接粘贴歌曲 ID / 分享链接再搜一次 →</div>`;
    $('dw-use').disabled = true;
    return;
  }
  box.innerHTML = ordered
    .map((c) => {
      const artists = artistNames(c.artists);
      const alb = albumName(c.album);
      const apiDur = Number.isFinite(c.durationMs) && c.durationMs > 0 ? c.durationMs : null;
      const delta = Number.isFinite(c.localDeltaMs)
        ? c.localDeltaMs
        : apiDur != null && known
          ? apiDur - rec.localDurationMs
          : null;
      const bits = [`id ${c.id}`];
      if (c.score != null) bits.push(`分数 ${c.score}`);
      bits.push(`接口 ${apiDur != null ? (apiDur / 1000).toFixed(1) + 's' : '—'}`);
      if (known) bits.push(`本地 ${(rec.localDurationMs / 1000).toFixed(1)}s`);
      const cmp = bits.join(' · ') + (delta != null ? ` · <b class="${durClass(delta)}">Δ${fmtDelta(delta)}s</b>` : '');
      const tags = [];
      if (c.ugc) tags.push('<span class="tag ugc">UGC 冒充</span>');
      else if ((c.catalog ?? 0) >= 0.99) tags.push('<span class="tag official">曲库正版</span>');
      if (c.fee === 1) tags.push('<span class="tag vip">会员</span>');
      return `<label class="cand ${state.pickedId === c.id ? 'on' : ''}" data-id="${c.id}">
        <input type="radio" name="cand" value="${c.id}" ${state.pickedId === c.id ? 'checked' : ''} />
        ${coverHtml(c)}
        <div class="info">
          <div class="t1">${esc(c.name)}${tags.join('')}</div>
          <div class="t2">${esc(artists)}${alb ? ` · ${esc(alb)}` : ''}</div>
          <div class="cmp">${cmp}</div>
        </div>
      </label>`;
    })
    .join('');
  box.querySelectorAll('.cand').forEach((el) => {
    el.addEventListener('click', () => {
      state.pickedId = Number(el.dataset.id);
      box.querySelectorAll('.cand').forEach((x) => x.classList.toggle('on', x === el));
      $('dw-use').disabled = false;
    });
  });
  $('dw-use').disabled = state.pickedId == null;
}

async function usePicked() {
  const rec = state.current;
  if (!rec || state.pickedId == null) return;
  $('dw-use').disabled = true;
  $('dw-use').textContent = '生成中…';
  try {
    const r = await api('/api/choose', { method: 'POST', body: { file: rec.file, musicId: state.pickedId } });
    Object.assign(rec, r.record);
    log(`✔ 手动指定：${rec.file} → ${r.record.best?.name} (id ${state.pickedId})`);
    closeDrawer();
    await loadRecords();
  } catch (e) {
    alert(e.message);
    $('dw-use').disabled = false;
  } finally {
    $('dw-use').textContent = '使用选中的候选';
  }
}

function closeDrawer() {
  $('drawer').hidden = true;
  $('dw-audio').pause();
  $('dw-audio').src = '';
  state.current = null;
}

// ── 客户端检查 ────────────────────────────────────────────

async function openClient() {
  $('modal-client').hidden = false;
  $('client-body').textContent = '正在读取客户端数据库（只读）…';
  try {
    const [off, roots] = await Promise.all([api('/api/offline'), api('/api/download-roots')]);
    renderClient(off, roots);
  } catch (e) {
    $('client-body').innerHTML = `<p class="bad">读取失败：${esc(e.message)}</p>`;
  }
}

function renderClient(off, roots) {
  const body = $('client-body');
  if (!off.found) {
    body.innerHTML = `<p class="bad">${esc(off.reason || '找不到客户端数据库')}</p>
      <div class="hintbox">这个功能只在装了网易云音乐客户端的机器上有意义。<br>数据库路径：<code>${esc(off.libDir || '未知')}</code></div>`;
    return;
  }
  const tracks = off.tracks || [];
  const dl = state.config.downloadRoot || '';
  const parts = [];
  parts.push(`<dl class="kv">
    <dt>客户端库目录</dt><dd><code>${esc(off.libDir)}</code></dd>
    <dt>offlineTrack 行数</dt><dd>${tracks.length ? `<span class="ok">${tracks.length}</span>` : '<span class="bad">0</span>'}</dd>
    <dt>当前下载目录设置</dt><dd>${dl ? `<code>${esc(dl)}</code>` : '<span class="bad">未设置</span>'}</dd>
  </dl>`);

  if (tracks.length) {
    parts.push(`<p class="ok">✔ 客户端下载清单里已经有歌了。</p>`);
    parts.push(`<table><thead><tr><th>歌名</th><th>歌手</th><th>相对路径</th></tr></thead><tbody>
      ${tracks
        .slice(0, 30)
        .map(
          (t) =>
            `<tr><td>${esc(t.trackName || '—')}</td><td>${esc(t.artistName || '—')}</td><td class="mono">${esc(t.newRelativePath || '—')}</td></tr>`,
        )
        .join('')}
    </tbody></table>`);
  } else {
    parts.push(`<p class="bad">✘ 客户端认为「已下载」的歌曲数是 0。</p>`);
  }

  parts.push(`<div class="hintbox">
    <b>要让它变成「已下载」，还差这几步（按顺序）：</b>
    <ol>
      <li>把已经写好 163key 的文件，放进客户端设置的<b>下载目录</b>里（子目录也可以）</li>
      <li>完全退出网易云音乐客户端（托盘也要退），再重新打开 —— 它启动时会扫一遍下载目录</li>
      <li>回到这里点「重新检查」，看 <code>offlineTrack</code> 行数是否变大</li>
    </ol>
    <p style="margin:8px 0 0">如果行数还是 0，说明<b>目录选错了</b>或者<b>标签没写对</b>。这就是这条链路的判据。</p>
  </div>`);

  if (roots?.candidates?.length) {
    parts.push(`<p class="sub" style="margin-top:14px">候选下载目录（点击填入设置）：</p><div class="cfg-hint">`);
    const html = roots.candidates
      .map((c) => `<button class="btn sm" data-root="${esc(c.path)}">${esc(c.path)}　<span class="mono">${esc(c.why)}</span></button>`)
      .join('');
    parts.push(html, '</div>');
  }

  body.innerHTML = parts.join('');
  body.querySelectorAll('button[data-root]').forEach((b) => {
    b.addEventListener('click', async () => {
      await api('/api/config', { method: 'POST', body: { downloadRoot: b.dataset.root } });
      state.config.downloadRoot = b.dataset.root;
      log(`下载目录已设为 ${b.dataset.root}`);
      openClient();
    });
  });
}

// ── 设置 ──────────────────────────────────────────────────

/**
 * 音乐目录快捷选择：只放系统音乐夹一个「默认」按钮 + 历史记录（每条带 ×）+ 清空。
 * 其他目录通过「浏览…」走后端原生对话框选，浏览器本身拿不到绝对路径。
 */
async function renderMusicRootChoices() {
  const box = $('cfg-root-hints');
  box.textContent = '加载中…';
  let roots = { systemMusicDir: '', candidates: [] };
  try {
    roots = await api('/api/music-roots');
  } catch {
    /* 接口失败也不挡设置面板，下面照样渲染历史 */
  }
  const history = Array.isArray(state.config.rootHistory) ? state.config.rootHistory : [];
  const sys = roots.systemMusicDir || '';
  const parts = [];
  parts.push('<div class="cfg-root-default">默认：');
  if (sys) {
    parts.push(`<button class="btn sm" data-root="${esc(sys)}" title="${esc(sys)}">${esc(sys)}</button>`);
  } else {
    parts.push('<span class="sub">%USERPROFILE%\\Music</span>');
  }
  parts.push('</div>');
  parts.push('<div class="cfg-root-history">历史：');
  if (!history.length) {
    parts.push('<span class="sub">（无）</span>');
  } else {
    for (const h of history) {
      parts.push(
        `<span class="cfg-root-item"><button class="btn sm" data-root="${esc(h)}" title="${esc(h)}">${esc(h)}</button>` +
          `<button class="btn sm cfg-root-del" data-del-root="${esc(h)}" title="从历史里删除">×</button></span>`,
      );
    }
  }
  parts.push('<button class="btn sm ghost" id="cfg-root-clear">清空历史</button></div>');
  box.innerHTML = parts.join('');

  box.querySelectorAll('button[data-root]').forEach((b) =>
    b.addEventListener('click', () => {
      $('cfg-root').value = b.dataset.root;
    }),
  );
  box.querySelectorAll('button[data-del-root]').forEach((b) =>
    b.addEventListener('click', async () => {
      try {
        const r = await api(`/api/root-history?path=${encodeURIComponent(b.dataset.delRoot)}`, { method: 'DELETE' });
        state.config.rootHistory = r.rootHistory || [];
        renderMusicRootChoices();
      } catch (e) {
        alert(e.message);
      }
    }),
  );
  const clear = $('cfg-root-clear');
  if (clear)
    clear.addEventListener('click', async () => {
      try {
        const r = await api('/api/root-history', { method: 'DELETE' });
        state.config.rootHistory = r.rootHistory || [];
        renderMusicRootChoices();
      } catch (e) {
        alert(e.message);
      }
    });
}

function openSettings() {
  const c = state.config;
  $('cfg-root').value = c.root || '';
  $('cfg-download').value = c.downloadRoot || '';
  $('cfg-limit').value = c.searchLimit ?? 100;
  $('cfg-queries').value = c.maxQueries ?? 2;
  $('cfg-sleep').value = c.sleepMs ?? 300;
  $('cfg-hints').textContent = '';
  $('cfg-root-hints').textContent = '';
  $('modal-settings').hidden = false;
  renderMusicRootChoices();
  api('/api/download-roots')
    .then((r) => {
      if (!r.candidates?.length) return;
      $('cfg-hints').innerHTML =
        '检测到的候选目录：' +
        r.candidates.map((x) => `<button class="btn sm" data-pick="${esc(x.path)}">${esc(x.path)}</button>`).join('');
      $('cfg-hints')
        .querySelectorAll('button[data-pick]')
        .forEach((b) =>
          b.addEventListener('click', () => {
            $('cfg-download').value = b.dataset.pick;
          }),
        );
    })
    .catch(() => {});
}

async function saveSettings() {
  try {
    const r = await api('/api/config', {
      method: 'POST',
      body: {
        root: $('cfg-root').value,
        downloadRoot: $('cfg-download').value,
        searchLimit: Number($('cfg-limit').value),
        maxQueries: Number($('cfg-queries').value),
        sleepMs: Number($('cfg-sleep').value),
      },
    });
    state.config = r.config;
    renderPaths();
    $('modal-settings').hidden = true;
    log(`设置已保存。保护目录：${(r.protectedRoots || []).join(' , ') || '(无)'}`);
    await loadRecords();
  } catch (e) {
    alert(e.message);
  }
}

// ── 事件绑定 ──────────────────────────────────────────────

$('btn-scan').onclick = () => startOp('scan');
$('btn-match').onclick = () => startOp('match');
$('btn-apply').onclick = () => startOp('apply');
$('btn-verify').onclick = () => startOp('verify');
$('btn-cancel').onclick = async () => {
  await api('/api/cancel', { method: 'POST', body: {} });
  log('已请求取消…');
};
$('btn-settings').onclick = openSettings;
$('cfg-root-browse').onclick = async () => {
  const btn = $('cfg-root-browse');
  btn.disabled = true;
  btn.textContent = '选择中…';
  try {
    const r = await api('/api/pick-folder', { method: 'POST', body: { initial: $('cfg-root').value } });
    if (r.cancelled) {
      if (r.error) alert(r.error);
      return;
    }
    if (r.path) $('cfg-root').value = r.path;
  } catch (e) {
    alert(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '浏览…';
  }
};
$('btn-client').onclick = openClient;
$('btn-login-close').onclick = closeLoginModal;
$('btn-login-refresh').onclick = startQrLogin;
$('btn-browser-login').onclick = startBrowserLogin;
$('btn-goto-import').onclick = () => {
  const wrap = $('login-import-wrap');
  if (wrap) wrap.open = true;
  openImportPanel();
};
$('btn-import-cancel').onclick = () => {
  const ta = $('import-cookie');
  if (ta) ta.value = '';
  setImportStatus('');
};
// 二维码折叠面板：展开时才去申请，避免一打开弹层就打风控接口
$('login-qr-wrap').addEventListener('toggle', (e) => {
  if (e.target.open) {
    const box = $('qr-box');
    if (box && /qr-hint/.test(box.innerHTML)) startQrLogin();
  }
});
$('btn-import-submit').onclick = submitImportCookie;
// Ctrl+Enter 直接提交，省得用户去点按钮
$('import-cookie').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    submitImportCookie();
  }
});
$('login-modal').addEventListener('click', (e) => {
  if (e.target === $('login-modal')) closeLoginModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('login-modal').hidden) closeLoginModal();
});
$('cfg-save').onclick = saveSettings;
$('cfg-cancel').onclick = () => ($('modal-settings').hidden = true);
$('client-close').onclick = () => ($('modal-client').hidden = true);
$('client-refresh').onclick = openClient;
$('dw-close').onclick = closeDrawer;
$('dw-use').onclick = usePicked;
$('dw-clear').onclick = async () => {
  if (!state.current) return;
  await api('/api/choose', { method: 'POST', body: { file: state.current.file, clear: true } });
  closeDrawer();
  await loadRecords();
};
$('dw-search').onclick = async () => {
  const kw = $('dw-kw').value.trim();
  if (!kw || !state.current) return;
  $('dw-candmeta').textContent = '搜索中…';
  $('dw-use').disabled = true;
  try {
    const r = await api('/api/search', {
      method: 'POST',
      body: { keyword: kw, limit: 50, file: state.current.file },
    });
    const hits = r.hits || [];
    if (!hits.length) {
      $('dw-candmeta').textContent = '没搜到';
      renderCands([], state.current);
      return;
    }
    state.pickedId = hits[0].id;
    renderCands(hits, state.current);
    $('dw-candmeta').textContent = `${hits.length} 条${r.byId ? '（按 ID 精确查）' : r.rankedByEngine ? '（已按匹配引擎打分排序）' : ''}`;
  } catch (e) {
    $('dw-candmeta').textContent = e.message;
  }
};
$('btn-clear-log').onclick = () => ($('log').textContent = '');

$('btn-pick-all').onclick = async () => {
  const btn = $('btn-pick-all');
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = '试算中…';
  try {
    const preview = await api('/api/pick-all', { method: 'POST', body: { dryRun: true } });
    if (!preview.total) {
      alert('没有可批量挑选的文件。\n\n只处理「待复核」且有时长合理候选的那些；\n时长不符、UGC 冒充的会保留给你人工判断。');
      return;
    }
    const lines = preview.plan
      .slice(0, 12)
      .map((p) => `· ${p.file}\n    → ${(p.pick.artists || []).join('/')} - ${p.pick.name} (id ${p.pick.id}, 分数 ${p.pick.score})`);
    const more = preview.plan.length > 12 ? `\n… 还有 ${preview.plan.length - 12} 个` : '';
    if (!confirm(`将为 ${preview.total} 个待复核文件写入「引擎评分最高」的候选：\n\n${lines.join('\n')}${more}\n\n确定执行？`)) return;
    btn.textContent = '写入中…';
    const r = await api('/api/pick-all', { method: 'POST', body: { dryRun: false } });
    log(`✔ 批量挑选：${r.applied}/${r.total} 个已按引擎打分重选` + (r.failed?.length ? `，失败 ${r.failed.length}` : ''));
    for (const f of r.failed || []) log(`  ❌ ${f.file}: ${f.error}`);
    await loadRecords();
  } catch (e) {
    alert(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
};

$('chips').addEventListener('click', (e) => {
  const b = e.target.closest('.chip');
  if (!b) return;
  $('chips').querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', c === b));
  state.filter = b.dataset.f;
  render();
});
$('filter-text').addEventListener('input', (e) => {
  state.filterText = e.target.value;
  render();
});
// 勾了封面就自动勾上文字元数据（封面改了就一定意味着要改专辑信息）
$('opt-cover').addEventListener('change', (e) => {
  if (e.target.checked) $('opt-meta').checked = true;
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!$('drawer').hidden) closeDrawer();
    $('modal-settings').hidden = true;
    $('modal-client').hidden = true;
  }
});

// ── 登录（扫码）─────────────────────────────────────────────
// 登录是增强项：没登录也能正常扫描/匹配/写入，这里只在拿到登录态时把按钮换成头像。
// 任何情况下都不把 cookie 写进 DOM、日志或请求体。

let loginPollTimer = null;

function stopLoginPoll() {
  if (loginPollTimer) {
    clearInterval(loginPollTimer);
    loginPollTimer = null;
  }
}

function setLoginStatus(text, cls = '') {
  const el = $('login-status');
  if (!el) return;
  el.textContent = text;
  el.className = `login-status${cls ? ` ${cls}` : ''}`;
}

function setImportStatus(text, cls = '') {
  const el = $('import-status');
  if (!el) return;
  el.textContent = text;
  el.className = `import-status${cls ? ` ${cls}` : ''}`;
}

/** 收起风控提示块 */
function hideBlocked() {
  const box = $('login-blocked');
  if (box) box.hidden = true;
}

/**
 * 展示风控拦截提示。
 * 文案要点：说清「不是你的操作有问题、也不是本工具的 bug」，给两个可行动的出口
 * （关代理重试 / 手动导入），redirectUrl 只作为链接文案展示，不自动跳转。
 */
function showBlocked(info = {}) {
  const box = $('login-blocked');
  const txt = $('blocked-text');
  if (!box || !txt) return;
  const code = info.code ? `（code ${info.code}）` : '';
  const msg = (info.message || '').trim();
  let html = `网易云判定当前网络环境有风险${code}${msg ? `：${msg}` : ''}。`;
  html += '<br />扫码这条路被风控挡住了，<strong>直接用上面的「用浏览器登录」</strong>最省事 —— 真实浏览器里登录不会触发风控。';
  if (info.redirectUrl) {
    html += `<br /><a href="${esc(info.redirectUrl)}" target="_blank" rel="noopener noreferrer">点这里查看网易云的风险提示页</a>`;
  }
  txt.innerHTML = html;
  box.hidden = false;
}

/** 打开手动导入面板（风控时一键切换，也随时能从按钮进） */
function openImportPanel() {
  const panel = $('import-panel');
  if (!panel) return;
  panel.hidden = false;
  setImportStatus('');
  setTimeout(() => $('import-cookie')?.focus(), 30);
}

function closeImportPanel() {
  const panel = $('import-panel');
  if (panel) panel.hidden = true;
  const ta = $('import-cookie');
  if (ta) ta.value = ''; // 关掉就把明文清掉，不在 DOM 里留着
  setImportStatus('');
}

/** 导入成功后统一收尾：刷新头像 → 关弹层 */
async function onLoginSucceeded(nickname) {
  stopLoginPoll();
  hideBlocked();
  closeImportPanel();
  await refreshLoginState();
  setLoginStatus(`登录成功：${nickname || '(无昵称)'}`, 'ok');
  setTimeout(() => {
    $('login-modal').hidden = true;
  }, 900);
}

async function submitImportCookie() {
  const ta = $('import-cookie');
  const btn = $('btn-import-submit');
  const raw = (ta?.value || '').trim();
  if (!raw) {
    setImportStatus('请先粘贴 Cookie 或 MUSIC_U 的值。', 'bad');
    return;
  }
  if (btn) btn.disabled = true;
  setImportStatus('正在校验…');
  try {
    const d = await api('/api/login/import', { method: 'POST', body: { cookie: raw } });
    if (!d.ok) {
      setImportStatus(d.reason || '导入失败', 'bad');
      return;
    }
    // 成功路径：先把输入框清掉再走公共收尾，避免明文留在 DOM
    if (ta) ta.value = '';
    setImportStatus(`导入成功：${d.nickname || '(无昵称)'}`, 'ok');
    await onLoginSucceeded(d.nickname);
  } catch (e) {
    setImportStatus(`导入失败：${e.message}`, 'bad');
  } finally {
    if (btn) btn.disabled = false;
  }
}


function showQr(data) {
  const box = $('qr-box');
  const mask = $('qr-mask');
  box.innerHTML = data.svg || '<span class="qr-hint">二维码生成失败</span>';
  mask.hidden = true;
  const urlEl = $('login-url');
  urlEl.textContent = data.url ? `扫不出来？把这段地址复制到手机浏览器：${data.url}` : '';
}

function renderAccount(st) {
  const box = $('account');
  if (!box) return;
  if (st.loggedIn) {
    const name = st.nickname || `uid ${st.userId ?? '-'}`;
    const av = st.avatarUrl
      ? `<img class="avatar" src="${esc(st.avatarUrl)}?param=64y64" alt="" />`
      : `<span class="avatar avatar-ph">${esc((st.nickname || '?').slice(0, 1))}</span>`;
    box.innerHTML = `<button class="btn ghost acct-btn acct-in" id="btn-account" title="点击查看登录状态 / 退出登录">${av}<span class="acct-name">${esc(name)}</span></button>`;
    $('btn-account').addEventListener('click', openAccountMenu);
  } else {
    box.innerHTML = `<button class="btn ghost acct-btn" id="btn-login" title="用手机网易云 App 扫码登录，可提高 VIP 曲目的匹配成功率">登录</button>`;
    $('btn-login').addEventListener('click', openLoginModal);
  }
}

function openAccountMenu() {
  const st = state.login || {};
  if (!st.loggedIn) return;
  const old = $('acct-menu');
  if (old) {
    old.remove();
    return; // 再点一次收起
  }
  const menu = document.createElement('div');
  menu.className = 'acct-menu';
  menu.id = 'acct-menu';
  menu.innerHTML = `
    <div class="acct-head">
      <strong>${esc(st.nickname || '(无昵称)')}</strong>
      <span class="acct-uid">${st.userId ? `uid ${esc(st.userId)}` : ''}</span>
    </div>
    <div class="acct-saved">凭证保存于 ${esc(st.savedAt || '未知')}</div>
    <button class="acct-item" id="acct-verify">校验登录态</button>
    <button class="acct-item danger" id="acct-logout">退出登录（删除本地凭证）</button>
  `;
  document.body.appendChild(menu);
  const btn = $('btn-account');
  const r = btn.getBoundingClientRect();
  menu.style.top = `${r.bottom + 6 + window.scrollY}px`;
  menu.style.left = `${Math.max(8, r.right - 240 + window.scrollX)}px`;
  $('acct-verify').addEventListener('click', () => {
    menu.remove();
    verifyLoginNow();
  });
  $('acct-logout').addEventListener('click', async () => {
    menu.remove();
    if (confirm('确定退出登录？本地 cookie.json 会被删除。')) await doLogout();
  });
  setTimeout(() => {
    const off = (ev) => {
      if (!menu.contains(ev.target) && !btn.contains(ev.target)) {
        menu.remove();
        document.removeEventListener('click', off);
      }
    };
    document.addEventListener('click', off);
  }, 0);
}

async function verifyLoginNow() {
  try {
    const r = await api('/api/login/verify', { method: 'POST' });
    if (r.valid) {
      await refreshLoginState();
      alert(`登录态有效：${r.nickname || '(无昵称)'}${r.userId ? ` (uid ${r.userId})` : ''}`);
    } else {
      await refreshLoginState();
      alert(`登录态已失效：${r.reason || '未知原因'}\n建议重新扫码登录。`);
    }
  } catch (e) {
    alert(`校验失败：${e.message}`);
  }
}

function openLoginModal() {
  $('login-modal').hidden = false;
  // 默认停在「用浏览器登录」，不主动打扫码接口 —— 扫码现在是被风控的次要路径
  $('qr-box').innerHTML = '<span class="qr-hint">展开后自动获取二维码</span>';
  $('qr-mask').hidden = true;
  $('login-url').textContent = '';
  const qrWrap = $('login-qr-wrap');
  if (qrWrap) qrWrap.open = false;
  const impWrap = $('login-import-wrap');
  if (impWrap) impWrap.open = false;
  hideBlocked();
  closeImportPanel();
  setLoginStatus('');
  setBrowserStatus('');
  // 顺着服务端状态恢复：如果上次的浏览器登录还开着，接着显示
  syncBrowserLoginStatus();
}

function closeLoginModal() {
  stopLoginPoll();
  stopBrowserPoll();
  $('login-modal').hidden = true;
  hideBlocked();
  closeImportPanel();
  setBrowserStatus('');
  // 关掉弹层也告诉服务端放弃这个会话，避免下次复用一个已经没人看的码
  api('/api/login/cancel', { method: 'POST' }).catch(() => {});
}

/* ── 浏览器登录（主推）──────────────────────────────────────
 * 服务端会起一个独立 Chrome 让用户自己登录，我们这边只轮询状态。
 * 不在这里做任何 cookie 处理 —— 凭证全程不出服务端。
 */
let browserPollTimer = null;

function setBrowserStatus(text, kind) {
  const el = $('browser-login-status');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'primary-note' + (kind ? ` ${kind}` : '');
}

function stopBrowserPoll() {
  if (browserPollTimer) {
    clearInterval(browserPollTimer);
    browserPollTimer = null;
  }
  const btn = $('btn-browser-login');
  if (btn) btn.disabled = false;
}

async function startBrowserLogin() {
  const btn = $('btn-browser-login');
  if (btn) btn.disabled = true;
  setBrowserStatus('正在打开浏览器…', 'wait');
  try {
    const d = await api('/api/login/browser/start', { method: 'POST' });
    if (!d.ok) {
      setBrowserStatus(d.error || '启动浏览器失败', 'bad');
      if (btn) btn.disabled = false;
      return;
    }
    setBrowserStatus(`登录小窗已打开，请在里面登录网易云音乐…`, 'wait');
    stopBrowserPoll();
    browserPollTimer = setInterval(pollBrowserLogin, 1500);
  } catch (e) {
    setBrowserStatus(`启动失败：${e.message}`, 'bad');
    if (btn) btn.disabled = false;
  }
}

async function pollBrowserLogin() {
  let d;
  try {
    d = await api('/api/login/browser/status');
  } catch {
    return; // 网络抖动，下一轮再试
  }
  if (d.status === 'running') {
    if (d.message) setBrowserStatus(d.message, 'wait');
    return;
  }
  if (d.status === 'done') {
    stopBrowserPoll();
    setBrowserStatus(`登录成功：${d.nickname || '(无昵称)'}`, 'ok');
    await onLoginSucceeded(d.nickname);
    return;
  }
  if (d.status === 'failed') {
    stopBrowserPoll();
    setBrowserStatus(d.message || '浏览器登录失败', 'bad');
    return;
  }
}

/** 打开弹层时恢复一次状态（用户可能中途关过弹层但浏览器还开着） */
async function syncBrowserLoginStatus() {
  try {
    const d = await api('/api/login/browser/status');
    if (d.status === 'running') {
      setBrowserStatus(d.message || '正在等待登录…', 'wait');
      stopBrowserPoll();
      browserPollTimer = setInterval(pollBrowserLogin, 1500);
    } else if (d.status === 'done') {
      setBrowserStatus(`登录成功：${d.nickname || '(无昵称)'}`, 'ok');
    } else if (d.status === 'failed') {
      setBrowserStatus(d.message || '上次登录失败', 'bad');
    }
  } catch {
    /* 忽略 */
  }
}

async function startQrLogin() {
  stopLoginPoll();
  hideBlocked();
  try {
    const d = await api('/api/login/start', { method: 'POST' });
    if (!d.ok) throw new Error(d.error || '取二维码失败');
    showQr(d);
    setLoginStatus('等待扫码…');
    loginPollTimer = setInterval(pollLogin, 2000);
  } catch (e) {
    setLoginStatus(`获取二维码失败：${e.message}`, 'bad');
  }
}

async function pollLogin() {
  try {
    const d = await api('/api/login/poll');
    if (d.status === 'waiting') {
      setLoginStatus('等待扫码…');
      return;
    }
    if (d.status === 'scanned') {
      setLoginStatus('已扫码，请在手机上点「确认登录」…', 'warn');
      return;
    }
    if (d.status === 'expired') {
      stopLoginPoll();
      $('qr-mask').hidden = false;
      setLoginStatus('二维码已过期，点「换一张」重新获取', 'bad');
      return;
    }
    // 风控拦截：不是「再等等」，直接给出口
    if (d.reason === 'blocked' || d.status === 'blocked') {
      stopLoginPoll();
      $('qr-mask').hidden = false;
      setLoginStatus('扫码被网易云风控拦截', 'bad');
      showBlocked(d);
      return;
    }
    if (d.status === 'confirmed' && d.ok) {
      await onLoginSucceeded(d.nickname);
      return;
    }
    if (d.reason === 'no-cookie') {
      stopLoginPoll();
      setLoginStatus('登录成功但没拿到凭证，请重试', 'bad');
      return;
    }
    if (d.reason === 'poll-error') {
      // 单次网络抖动，继续轮询，别打断用户
      return;
    }
    if (d.reason === 'no-session') {
      stopLoginPoll();
      setLoginStatus('登录会话已失效，点「换一张」重新获取', 'bad');
    }
  } catch (e) {
    // 轮询失败静默重试，避免刷屏
  }
}

async function refreshLoginState() {
  try {
    state.login = await api('/api/login/state');
    renderAccount(state.login);
  } catch {
    /* 拿不到登录态就保持原样 */
  }
}

async function doLogout() {
  try {
    await api('/api/login/logout', { method: 'POST' });
    await refreshLoginState();
    alert('已退出登录，本地凭证已删除。');
  } catch (e) {
    alert(`退出失败：${e.message}`);
  }
}

// ── SSE ───────────────────────────────────────────────────

function connectSSE() {
  const es = new EventSource('/api/events');
  es.addEventListener('job', (e) => {
    const job = JSON.parse(e.data);
    setJob(job);
    if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
      setTimeout(async () => {
        try {
          if (job.op === 'verify') state.verify = await api('/api/verify-result');
          await loadRecords();
        } catch {
          /* 报告可能还没生成 */
        }
      }, 200);
    }
  });
  es.addEventListener('progress', (e) => onProgress(JSON.parse(e.data)));
  es.onerror = () => {
    /* EventSource 自己会重连 */
  };
}

// ── 启动 ──────────────────────────────────────────────────

(async () => {
  try {
    await loadState();
    await loadRecords();
    await refreshLoginState();
    connectSSE();
    log('就绪。① 扫描 → ② 匹配 → 复核 → ③ 写入 → ④ 校验。');
  } catch (e) {
    log(`启动失败：${e.message}`);
  }
})();
