// gate-nav-forensics.mjs — 右轨地图跳转的呈现帧取证量具。
//
// 量什么：真实输入（CDP Input 域的鼠标事件点到右轨地图）之前，在页面里启动逐帧记录——帧号、帧时间（rAF 时间戳，同一帧所有回调相同）、
//   performance.now、目标标记顶边相对滚动视口顶边的 CSS 像素差、末端块底边相对视口底边的差、合并占位侵入视口的像素数、
//   以及首个输入后帧的视口覆盖采样（正文 / 合并占位 / 占位块 / 空白的占比）。
//   输入由页面自己的 capture 监听打时间戳；「输入生效后首个提交到屏幕的帧」= 第一条 t ≥ 输入时刻的帧记录。
//   读数时机是关键：rAF 回调跑在一帧的开头，它量到的版面可能被同一帧里更晚的 rAF 回调改掉——那不是用户看到的画面；
//   所以每帧的读数在 ResizeObserver 回调里做（它跑在同一帧全部 rAF 回调与样式 / 布局之后、绘制之前，量到的就是这一帧
//   要画上去的版面）。rAF 只当帧时钟：计数、翻转一个 1px 探针的高度（保证本帧布局后有通知），并记下没有读到数的帧。
// 判什么（analyzeJump，纯函数，vitest 离线回归）：首帧已有目标正文且无合并占位入视；停手 400–2000 ms 锚点位移 ≤1 px；
//   末端块底边贴齐视口底边且保持；反向滚轮后新输入接管、贴底取消、不回漂；晚到图片 / 公式出图后锚点不漂。
//   采帧缺失、首个输入后帧没有读数或没有覆盖采样、输入没打到地图、无法区分首次呈现 → INSUFFICIENT（证据不足，fail-closed，门禁按失败计）。
// 不做什么：帧节律类计时只记录不作否决（32 Hz 远程屏）；不改判据迁就产品；目标真值来自语料清单，
//   点击点按产品此刻的刻度换算——用户点的就是地图上那一条，落点对不对由页面几何说话。
// 点击是整像素的（量具前提，实测）：鼠标事件只能落在整数 CSS 像素上（页面收到的 clientY 是向下取整的），
//   一条轨道像素在这份语料上约合正文一千像素——按标记中心的小数坐标去点，真实点击点落在标记上方最多一千像素处，
//   产品把点到的那个文档位置放到视口顶（契约第 2 步），语料标记就落在视口之外。所以中段点击一律在整数像素上发起，
//   首帧核对的「目标正文」是按产品此刻刻度反查出的、点到的那个地址所在的块（landed），语料标记只作停手后位移的锚。
//   落点之前还要等刻度静止：复位到顶会触发一轮分批重估，滚动总高每帧都在变，点之前算好的比例到点下去时已是另一个地址。
// 本文件不 import gate-lib（它在模块顶层就起静态服务，vitest 导不进）；页面脚本经 toString() 注入，必须自包含。

export const NAV_CRITERIA = Object.freeze({
  /** 停手多久后开始量锚点位移（给落位与首批测量留的时间） */
  anchorMs: 400,
  /** 位移窗口的终点（停手后） */
  horizonMs: 2000,
  /** 锚点位移上限（CSS px） */
  driftMaxPx: 1,
  /** 末端贴底：末块底边与视口底边差的上限（CSS px） */
  flushMaxPx: 1,
  /** 合并占位侵入视口超过这个像素数就算「落在占位区」 */
  spacerMaxPx: 0.5,
  /** 输入前至少录到几帧才算取证已启动 */
  minPreFrames: 1,
  /** 首个输入后帧的视口覆盖采样里，合并占位 + 占位块合计超过这个占比就算「落在占位区」 */
  placeholderMaxShare: 0.02,
  /** 首个输入后帧的视口覆盖采样里，空白超过这个占比就算「空白帧」 */
  blankMaxShare: 0.6,
  /** 反向滚轮至少要让滚动位置离开落点这么多像素，才算新输入接管 */
  wheelMinMovePx: 50,
});

/**
 * 纵向位置 yDoc（滚动内容坐标，px）落在哪一块、块内多深：与地图的反查同一规则（最后一个顶边不晚于它的块；落在上一块底边之后的
 * 空隙里归下一块）。tableAt(k) 给第 k 块顶边在滚动内容坐标里的位置，heightAt(k) 给它此刻登记的高度；count 是顶层块数。
 * 返回 { index, within, offset }；表读不出来（没有布局表）返回 null。
 */
export function navLandedAddress(yDoc, count, tableAt, heightAt) {
  if (!(count > 0) || !Number.isFinite(yDoc)) return null;
  let low = 0, high = count - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (tableAt(middle) <= yDoc) low = middle; else high = middle - 1;
  }
  let index = low, within = heightAt(index) > 0 ? (yDoc - tableAt(index)) / heightAt(index) : 1;
  if (within >= 1 && index + 1 < count) { index++; within = 0; }
  within = Math.min(1, Math.max(0, within));
  return { index, within, offset: within * heightAt(index) };
}

// ── 页面侧：自包含脚本（经 toString() 注入，不得引用模块作用域） ────────────────────────────────

/**
 * 装进取证记录器。config = { marks: { mid: {text}, late: {text}, end: {text} } }。
 * 返回 window.__navfx：arm / collect / point / track / state / wheelPoint / scrollTop / stop。
 */
export function navfxInstall(config, landedAddress) {
  const surface = window.__zieditTest?.getMarkdownSurface?.();
  const view = surface?.kernel?.view;
  const scroller = surface?.scroller ?? document.querySelector('.md-pm-scroll');
  if (!surface || !view || !scroller) return { ok: false, reason: 'no-pm-surface' };
  const doc = view.state.doc;
  const win = surface.window ?? surface.kernel?.windowHost ?? null;
  const offsets = [];
  doc.forEach((node, offset) => offsets.push(offset));
  const types = [];
  doc.forEach(node => types.push(node.type.name));
  const locate = text => {
    let hit = null;
    doc.forEach((node, offset, index) => { if (!hit && node.textContent.includes(text)) hit = { index, pos: offset, type: node.type.name, text }; });
    return hit;
  };
  const marks = {};
  for (const [key, value] of Object.entries(config.marks ?? {})) marks[key] = locate(typeof value === 'string' ? value : value.text);
  const late = marks.late ? { image: { index: marks.late.index - 2, text: '' }, math: { index: marks.late.index - 1, text: '' } } : null;
  /** 没有文字的块（公式、图表、图片段落）按结构认：textContent 对它们是空的，光比文字等于没比。 */
  const kindMatches = (m, el) => {
    if (!m.kind) return true;
    if (m.kind === 'image') return !!el.querySelector('img');
    return !!el.querySelector('.md-render-node');
  };
  const elOf = m => {
    if (!m) return null;
    const children = view.dom.children;
    if (children.length === doc.childCount) return children[m.index] ?? null;
    const node = view.nodeDOM(offsets[m.index]);
    return node && node.nodeType === 1 ? node : null;
  };
  const isPh = el => !el || !el.isConnected || el.classList.contains('md-window-ph') || el.hidden === true;
  const baseRect = () => scroller.getBoundingClientRect();
  const measure = (m, withText) => {
    const el = elOf(m);
    if (isPh(el)) return { p: 0 };
    const base = baseRect(), r = el.getBoundingClientRect();
    if (!(r.height > 0)) return { p: 0 };
    const out = { p: 1, top: +(r.top - base.top).toFixed(2), bottom: +(r.bottom - base.top).toFixed(2), h: +r.height.toFixed(2) };
    if (withText) out.text = el.textContent.includes(m.text) && kindMatches(m, el) ? 1 : 0;
    return out;
  };
  const rawHeight = m => { const el = elOf(m); return isPh(el) ? 0 : +el.getBoundingClientRect().height.toFixed(1); };
  const spacerOverlap = () => {
    const base = baseRect();
    const own = Array.isArray(win?.spacers) ? win.spacers.filter(el => el && el.isConnected) : [];
    const list = own.length ? own : view.dom.querySelectorAll('.md-window-spacer');
    let px = 0;
    for (const el of list) {
      if (el.hidden) continue;
      const r = el.getBoundingClientRect();
      if (!(r.height > 0)) continue;
      const overlap = Math.min(r.bottom, base.bottom) - Math.max(r.top, base.top);
      if (overlap > px) px = overlap;
    }
    return +px.toFixed(1);
  };
  const lateHeights = () => {
    if (!late) return undefined;
    const imageEl = elOf(late.image), mathEl = elOf(late.math);
    const img = imageEl?.querySelector('img') ?? null;
    const preview = mathEl?.querySelector('.md-render-preview') ?? null;
    return {
      img: rawHeight(late.image), math: rawHeight(late.math),
      loaded: img && img.complete && img.naturalWidth > 0 ? 1 : 0,
      mathState: isPh(mathEl) ? 'hidden' : preview ? (preview.dataset.renderState ?? '') : 'plain',
    };
  };
  const rec = (f, t) => {
    const base = baseRect();
    const out = { f, t: +t.toFixed(1), st: Math.round(scroller.scrollTop * 10) / 10, sh: scroller.scrollHeight, ch: scroller.clientHeight, vh: +base.height.toFixed(1),
      sp: spacerOverlap(), gen: win ? (win.generation ?? null) : null };
    for (const key of Object.keys(marks)) out[key] = measure(marks[key], true);
    const lh = lateHeights();
    if (lh) out.lh = lh;
    return out;
  };
  const trace = [], restoreTrace = [];
  if (config.trace && win) {
    const snapshot = () => ({ st: scroller.scrollTop, anchor: win.anchor ? { ...win.anchor } : null, address: win.addressAtTop?.() ?? null, mid: rec(0, performance.now()).mid });
    for (const name of ['commitTable', 'rememberReading', 'resized', 'sync']) {
      const original = win[name];
      if (typeof original !== 'function') continue;
      restoreTrace.push(() => { win[name] = original; });
      win[name] = function (...args) {
        const before = snapshot();
        const result = original.apply(this, args);
        trace.push({ name, t: performance.now(), before, after: snapshot() });
        return result;
      };
    }
  }

  /** 视口覆盖采样：在滚动视口里打一张网格，逐点看命中的是什么（正文 / 合并占位 / 占位块 / 空白）。
   *  只在输入后的第一帧与收集时各做一次——这是帧精确的「这一帧视口里是什么」，补 screencast 会漏帧的短板。 */
  const coverage = () => {
    const base = baseRect();
    const count = { content: 0, spacer: 0, placeholder: 0, blank: 0, other: 0 };
    const cols = 16, rows = 10;
    for (let row = 0; row < rows; row++) for (let col = 0; col < cols; col++) {
      const el = document.elementFromPoint(base.left + (col + 0.5) * base.width / cols, base.top + (row + 0.5) * base.height / rows);
      if (!el) { count.blank++; continue; }
      if (el.classList.contains('md-window-spacer')) count.spacer++;
      else if (el.classList.contains('md-window-ph')) count.placeholder++;
      else if (el === scroller || el === view.dom || !scroller.contains(el)) count.blank++;
      else if (view.dom.contains(el)) count.content++;
      else count.other++;
    }
    const total = cols * rows;
    return { content: +(count.content / total).toFixed(3), spacer: +(count.spacer / total).toFixed(3), placeholder: +(count.placeholder / total).toFixed(3),
      blank: +(count.blank / total).toFixed(3), other: +(count.other / total).toFixed(3) };
  };

  // 帧时钟 + 布局后读数（见文件头的「读数时机」）。探针是一个固定定位、不可见、不参与命中的 1px 元素，挂在 body 上；
  // 每帧翻转高度，本帧布局完成后 ResizeObserver 必有通知，回调里量到的就是这一帧要画上去的版面。
  if (typeof ResizeObserver !== 'function') return { ok: false, reason: 'no-resize-observer' };
  let frame = 0, running = true, cur = null, pending = false, gaps = [];
  const buf = { armedAt: 0, frames: [], inputs: [], first: null, cov: {}, trace };
  const probe = document.createElement('div');
  probe.setAttribute('data-navfx-probe', '');
  probe.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;visibility:hidden;pointer-events:none;contain:strict;';
  (document.body ?? document.documentElement).appendChild(probe);
  const tick = ts => {
    if (!running) return;
    if (cur && cur.armed && !cur.sampled) gaps.push(cur.ft);
    frame++;
    cur = { f: frame, ft: +Number(ts).toFixed(1), sampled: false, armed: !!buf.armedAt, pre: buf.armedAt ? { st: scroller.scrollTop, gen: win ? win.generation ?? null : null } : null };
    probe.style.height = frame % 2 ? '1px' : '2px';
    requestAnimationFrame(tick);
  };
  const ro = new ResizeObserver(() => {
    if (!running || !cur || !buf.armedAt || cur.sampled) return;
    cur.sampled = true;
    const r = rec(cur.f, performance.now());
    r.ft = cur.ft; r.pre = cur.pre; r.gaps = gaps; gaps = [];
    buf.frames.push(r);
    if (buf.frames.length > 4000) buf.frames.splice(0, 1000);
    // 有输入之后的第一个读数帧：做一次视口覆盖采样（帧精确的「这一帧视口里是什么」）
    if (pending) { pending = false; buf.cov[cur.f] = { f: cur.f, t: r.t, ...coverage() }; if (!buf.first) buf.first = buf.cov[cur.f]; }
  });
  ro.observe(probe);
  requestAnimationFrame(tick);
  const stamp = (type, event) => {
    if (!buf.armedAt) return;
    pending = true;
    buf.inputs.push({ type, t: +performance.now().toFixed(1), x: +event.clientX.toFixed(1), y: +event.clientY.toFixed(1),
      // 命中元素同时记类名与标签：只记类名时分不清「命中了无类名的容器」与「事件没送达」
      target: String(event.target?.className ?? '').slice(0, 40), tag: String(event.target?.tagName ?? ''), map: event.target?.closest?.('.minimap') ? 1 : 0, dy: event.deltaY ?? null, buttons: event.buttons ?? 0 });
  };
  const onDown = event => stamp('down', event);
  const onMove = event => { if (event.buttons) stamp('move', event); };
  const onUp = event => stamp('up', event);
  const onWheel = event => stamp('wheel', event);
  document.addEventListener('mousedown', onDown, true);
  document.addEventListener('mousemove', onMove, true);
  document.addEventListener('mouseup', onUp, true);
  document.addEventListener('wheel', onWheel, true);

  const root = () => document.querySelector('.editor-rail .minimap');
  const track = () => {
    const el = root();
    if (!el) return null;
    const r = el.getBoundingClientRect();
  // 轨顶留白以组件的实际几何为准：.mm-viewport 的 top 就是它（010 US4 起统一为 10，不再按有无标尺切 29 / 10；
  // 硬编码旧模型会把「地图底边」点在离底 19px 处，比例不足 1，末端跳转就被误判成落空）
  const inset = parseFloat(getComputedStyle(el.querySelector('.mm-viewport') ?? el).top) || 0;
    const visible = r.width > 0 && r.height > 0 && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    return { x: r.left + r.width / 2, top: r.top + inset, height: Math.max(1, r.height - inset - 10), inset, visible };
  };
  const meta = () => {
    const base = baseRect(), prose = view.dom;
    const style = getComputedStyle(prose);
    return {
      mode: surface.kernel?.mode ?? null, editable: view.editable === true, blocks: doc.childCount, docSize: doc.content.size,
      windowActive: !!(win && (win.isActive ?? win.active)), generation: win ? win.generation ?? null : null,
      viewport: { w: innerWidth, h: innerHeight }, dpr: devicePixelRatio, visibility: document.visibilityState,
      scroller: { top: +base.top.toFixed(1), bottom: +base.bottom.toFixed(1), height: +base.height.toFixed(1), left: +base.left.toFixed(1), width: +base.width.toFixed(1) },
      prosePaddingBottom: parseFloat(style.paddingBottom) || 0, prosePaddingTop: parseFloat(style.paddingTop) || 0,
      track: track(), timeOrigin: performance.timeOrigin,
      marks: Object.fromEntries(Object.entries(marks).map(([key, m]) => [key, m ? { index: m.index, type: m.type } : null])),
      late: late ? { image: { index: late.image.index, type: types[late.image.index] ?? null }, math: { index: late.math.index, type: types[late.math.index] ?? null } } : null,
      /** 中段点击点到的地址（见 point）：首帧按它核对，语料标记只作位移的锚。 */
      landed: marks.landed ? { ...marks.landed } : null,
    };
  };
  /** 目标块在产品此刻刻度上的中心（滚动内容坐标）：按布局表反查；没有布局表时按页面几何量。 */
  const markPx = m => {
    const active = !!(win && (win.isActive ?? win.active) && typeof win.blockTop === 'function' && typeof win.blockHeight === 'function');
    if (active) return { active, px: (Number.isFinite(win.origin) ? win.origin : 0) + win.blockTop(m.index) + win.blockHeight(m.index) / 2 };
    const el = elOf(m);
    if (isPh(el)) return { active, px: NaN };
    const r = el.getBoundingClientRect();
    return { active, px: scroller.scrollTop + (r.top - baseRect().top) + r.height / 2 };
  };
  const api = {
    version: 2,
    arm() { buf.frames = []; buf.inputs = []; buf.first = null; buf.cov = {}; gaps = []; pending = false; trace.length = 0; buf.armedAt = +performance.now().toFixed(1); return { armedAt: buf.armedAt, frame }; },
    collect() { return { armedAt: buf.armedAt, frames: buf.frames.slice(), inputs: buf.inputs.slice(), first: buf.first, cov: buf.cov, coverageEnd: coverage(), meta: meta(), now: +performance.now().toFixed(1), trace: trace.slice() }; },
    track,
    wheelPoint() { const r = baseRect(); return { x: r.left + r.width * 0.4, y: r.top + r.height * 0.5 }; },
    state() { const s = rec(0, performance.now()); return { ...s, topPresented: !isPh(elOf({ index: 0 })), now: s.t, reestimateCursor: win ? win.reestimateCursor ?? null : null }; },
    scrollTop(value) { scroller.scrollTop = Number(value) || 0; return scroller.scrollTop; },
    /**
     * 点击点：整数像素。中段——标记中心所在的那个像素行：真实点击只能落在整数 CSS 像素上（页面收到的 clientY 向下取整），
     * 一条轨道像素约合正文一千像素，按小数坐标点下去标记会落到视口之外；所以按整数像素反查出点到的地址（landed），
     * 首帧核对它，语料标记只作位移的锚。末端取轨道最后一个可点击像素（映射文末）。
     * ratio 是标记中心的精确比例（按比例落位的场景用，见 land；那时点到的地址就是标记这一块、块内一半，landed 按它记）。
     */
    point(key) {
      const t = track();
      if (!t || !t.visible) return { ok: false, reason: 'minimap-hidden' };
      const m = marks[key];
      if (!m) return { ok: false, reason: 'marker-missing:' + key };
      // 末端没有「点到的地址」：先清掉上一跳留下的 landed，否则首帧核对会拿着中段那段文字去文末找（判成落空）
      if (key === 'end') { marks.landed = null; return { ok: true, x: Math.floor(t.x), y: Math.floor(t.top + t.height - 0.5), ratio: 1, scale: 'track-last-pixel' }; }
      const { active, px } = markPx(m);
      if (!Number.isFinite(px)) return { ok: false, reason: 'target-not-measurable' };
      const total = scroller.scrollHeight;
      const ratio = Math.min(1, Math.max(0, px / total));
      const y = Math.floor(t.top + ratio * t.height), x = Math.floor(t.x);
      // 与地图的 jump 同一换算：轨道偏移 → 比例（最后一行像素是文末）→ 滚动内容坐标
      const offset = y - t.top, inner = t.height;
      const clickRatio = offset >= inner - 1 ? 1 : Math.min(1, Math.max(0, offset / inner));
      const out = { ok: true, x, y, ratio: +ratio.toFixed(6), px: +px.toFixed(1), total, markY: +(t.top + ratio * t.height).toFixed(2),
        scale: active ? 'layout-table' : 'dom' };
      marks.landed = null;
      // 点到的地址：按比例落位（见 land）是标记中心的精确位置；鼠标点击是整数像素行对应的文档位置
      const addressAt = key === 'late' ? ratio : clickRatio;
      if (active && landedAddress && addressAt < 1) {
        const origin = Number.isFinite(win.origin) ? win.origin : 0;
        const hit = landedAddress(addressAt * total, doc.childCount, k => origin + win.blockTop(k), k => win.blockHeight(k));
        if (hit) {
          const node = doc.child(hit.index), first = node.firstChild;
          const kind = node.type.name === 'paragraph' && node.childCount === 1 && first?.type.name === 'image' ? 'image'
            : node.type.name === 'math_block' || node.type.name === 'mermaid_block' ? node.type.name : null;
          // 只取块首的连续文字，遇到行内公式 / 图片等非文本节点即止：它们渲染前后的 DOM 文字与模型不一样
          //（即时渲染里公式排版前后就不同），拿整段模型文字去页面上找会把已命中的落点判成落空。
          let lead = ''; const take = n => n.forEach(child => { if (lead.length >= 40) return; if (child.isText) lead += child.text; else if (child.isInline) lead += '\n'; else take(child); });
          take(node); const text = lead.split('\n')[0].trim().slice(0, 40);
          marks.landed = { key, index: hit.index, pos: offsets[hit.index], type: node.type.name, kind, text, offset: +hit.offset.toFixed(2) };
          out.landed = { index: hit.index, type: node.type.name, kind, offset: +hit.offset.toFixed(2), text: text.slice(0, 20) };
        }
      }
      out.clickRatio = +clickRatio.toFixed(6);
      return out;
    },
    /** 按比例落位（不经鼠标）：与地图点击同一条路径（快照 → 反查 → 窗口落位），只是比例是精确的。输入记录记为 land。 */
    land(ratio) {
      const adapter = surface.railAdapter?.();
      if (!adapter?.surface?.scrollToRatio) return { ok: false, reason: 'no-rail-surface' };
      if (buf.armedAt) { pending = true; buf.inputs.push({ type: 'land', t: +performance.now().toFixed(1), x: 0, y: 0, target: 'rail-surface', map: 1, dy: null, buttons: 0, ratio: +Number(ratio).toFixed(6) }); }
      const snap = adapter.surface.snapshot();
      adapter.surface.scrollToRatio(Number(ratio), snap);
      return { ok: true, version: snap.version, height: snap.height };
    },
    /** 清空图片本征尺寸记忆（经 Markdown 面的测试桥）：晚到场景要从零开始，否则同一地址的图不再迟到。 */
    forgetImageSizes() {
      const surface = window.__zieditTest?.getMarkdownSurface?.();
      if (!surface?.forgetImageSizes) return { ok: false, reason: 'no-image-size-bridge' };
      surface.forgetImageSizes();
      return { ok: true };
    },
    stop() {
      running = false;
      for (const restore of restoreTrace.splice(0)) restore();
      try { ro.disconnect(); } catch {}
      try { probe.remove(); } catch {}
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('mouseup', onUp, true);
      document.removeEventListener('wheel', onWheel, true);
      return true;
    },
  };
  window.__navfx = api;
  const m = meta();
  return { ok: true, sampler: 'resize-observer-post-layout', windowActive: m.windowActive, blocks: m.blocks, docSize: m.docSize, mode: m.mode, marks: m.marks, late: m.late,
    track: m.track, scroller: m.scroller, viewport: m.viewport, dpr: m.dpr, visibility: m.visibility, prosePaddingBottom: m.prosePaddingBottom, prosePaddingTop: m.prosePaddingTop };
}

/**
 * 测试替身：把「换窗」推迟用户看得见的一帧，模拟「滚动先到、内容下一帧才换入」。
 * kind = 'swap'：包一层的 apply 隔一个呈现帧才执行；没有视口窗口可包时退到 'scroll'：把滚动容器上的 scrollTop 写入隔一个呈现帧。
 * 两层 rAF 才算「一帧」：单层 rAF 只把换窗推到同一帧的回调阶段，这一帧画出来的仍是新内容（换窗语句在滚动事件的同步段里，
 * 滚动步早于 rAF）；两层 rAF 让旧画面 / 占位原样提交一帧，下一帧才换入——这才是量具必须抓到的迟到。
 * on = false 撤掉替身（恢复原型方法或原来的自有属性）。
 */
export function navfxDouble(kind, on) {
  const surface = window.__zieditTest?.getMarkdownSurface?.();
  if (!surface) return { ok: false, reason: 'no-surface' };
  const store = (window.__navfxDouble ??= {});
  const later = fn => requestAnimationFrame(() => requestAnimationFrame(fn));
  if (on) {
    if (kind === 'swap') {
      const win = surface.window ?? surface.kernel?.windowHost ?? null;
      if (!win || typeof win.apply !== 'function') return { ok: false, reason: 'no-window-controller' };
      if (store.apply) return { ok: true, kind, already: true };
      const hadOwn = Object.prototype.hasOwnProperty.call(win, 'apply');
      const original = win.apply;
      store.apply = { win, hadOwn, original, deferred: 0 };
      win.apply = function (ranges) { store.apply.deferred++; later(() => original.call(this, ranges)); };
      return { ok: true, kind, hadOwn, active: !!(win.isActive ?? win.active), deferFrames: 1 };
    }
    if (kind === 'scroll') {
      const scroller = surface.scroller ?? document.querySelector('.md-pm-scroll');
      if (!scroller) return { ok: false, reason: 'no-scroller' };
      if (store.scrollTop) return { ok: true, kind, already: true };
      const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
      const hadOwn = Object.prototype.hasOwnProperty.call(scroller, 'scrollTop');
      store.scrollTop = { scroller, hadOwn, desc, own: hadOwn ? Object.getOwnPropertyDescriptor(scroller, 'scrollTop') : null, deferred: 0 };
      Object.defineProperty(scroller, 'scrollTop', { configurable: true, enumerable: desc.enumerable,
        get() { return desc.get.call(this); },
        set(value) { store.scrollTop.deferred++; later(() => desc.set.call(this, value)); } });
      return { ok: true, kind, hadOwn, deferFrames: 1 };
    }
    return { ok: false, reason: 'unknown-kind:' + kind };
  }
  const out = { ok: true, kind, off: true };
  if (store.apply) {
    if (store.apply.hadOwn) store.apply.win.apply = store.apply.original; else delete store.apply.win.apply;
    out.deferred = store.apply.deferred;
    delete store.apply;
  }
  if (store.scrollTop) {
    if (store.scrollTop.hadOwn) Object.defineProperty(store.scrollTop.scroller, 'scrollTop', store.scrollTop.own); else delete store.scrollTop.scroller.scrollTop;
    out.deferred = store.scrollTop.deferred;
    delete store.scrollTop;
  }
  return out;
}

/** 让地址含 match 的图片在 delayMs 之后才真正开始加载（晚到出图的条件）。on = false 恢复。 */
export function navfxLateImage(match, delayMs, on) {
  const proto = HTMLImageElement.prototype;
  const store = (window.__navfxLate ??= {});
  if (on) {
    if (store.on) return { ok: true, already: true };
    store.desc = Object.getOwnPropertyDescriptor(proto, 'src');
    store.on = true; store.delayed = 0;
    const desc = store.desc;
    Object.defineProperty(proto, 'src', { configurable: true, enumerable: desc.enumerable,
      get() { return desc.get.call(this); },
      set(value) { if (String(value).includes(match)) { store.delayed++; setTimeout(() => desc.set.call(this, value), delayMs); } else desc.set.call(this, value); } });
    return { ok: true };
  }
  if (store.on) { Object.defineProperty(proto, 'src', store.desc); store.on = false; }
  return { ok: true, off: true, delayed: store.delayed ?? 0 };
}

/** 一张截帧里滚动视口区域的「墨迹」占比（与背景色差超过阈值的像素比例），用作首帧是否空白的像素佐证。 */
export async function navfxInk(b64, rect) {
  const blob = await (await fetch('data:image/jpeg;base64,' + b64)).blob();
  const bitmap = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0);
  const sx = bitmap.width / innerWidth, sy = bitmap.height / innerHeight;
  const x = Math.max(0, Math.floor(rect.left * sx)), y = Math.max(0, Math.floor(rect.top * sy));
  const w = Math.max(1, Math.min(Math.floor(rect.width * sx), bitmap.width - x)), h = Math.max(1, Math.min(Math.floor(rect.height * sy), bitmap.height - y));
  const { data } = ctx.getImageData(x, y, w, h);
  const corner = (cx, cy) => { const i = (cy * w + cx) * 4; return [data[i], data[i + 1], data[i + 2]]; };
  const bg = corner(2, 2), alt = corner(w - 3, h - 3);
  let ink = 0, total = 0;
  for (let i = 0; i < data.length; i += 12) {
    total++;
    const d0 = Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]);
    const d1 = Math.abs(data[i] - alt[0]) + Math.abs(data[i + 1] - alt[1]) + Math.abs(data[i + 2] - alt[2]);
    if (Math.min(d0, d1) > 72) ink++;
  }
  return { ink: +(ink / Math.max(1, total)).toFixed(4), bg, alt, w, h, image: [bitmap.width, bitmap.height] };
}

// ── 节点侧：驱动 ───────────────────────────────────────────────────────────────────────────────

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function createNavForensics(cdp, { marks, trace = false }) {
  const ev = expr => cdp.evaluate(expr);
  const fx = {
    install: () => ev('(function () { const landedAddress = ' + navLandedAddress.toString() + '; return (' + navfxInstall.toString() + ')(' + JSON.stringify({ marks, trace }) + ', landedAddress); })()'),
    arm: () => ev('window.__navfx.arm()'),
    collect: () => ev('window.__navfx.collect()'),
    point: key => ev('window.__navfx.point(' + JSON.stringify(key) + ')'),
    track: () => ev('window.__navfx.track()'),
    state: () => ev('window.__navfx.state()'),
    wheelPoint: () => ev('window.__navfx.wheelPoint()'),
    scrollTop: value => ev('window.__navfx.scrollTop(' + Number(value) + ')'),
    land: ratio => ev('window.__navfx.land(' + Number(ratio) + ')'),
    stop: () => ev('window.__navfx.stop()').catch(() => null),
    double: (kind, on) => ev('(' + navfxDouble.toString() + ')(' + JSON.stringify(kind) + ',' + !!on + ')'),
    forgetImageSizes: () => cdp.evaluate('window.__navfx.forgetImageSizes()'),
    lateImage: (match, delayMs, on) => ev('(' + navfxLateImage.toString() + ')(' + JSON.stringify(match) + ',' + Number(delayMs) + ',' + !!on + ')'),
    ink: (b64, rect) => ev('(' + navfxInk.toString() + ')(' + JSON.stringify(b64) + ',' + JSON.stringify(rect) + ')'),
    /** 回到文首并等窗口落到顶部：滚动位置 0、无合并占位入视、首块真实呈现，连续两次读数一致；
     *  再等刻度静止——复位触发的分批重估每帧都在改滚动总高，点之前算的比例到点下去时要是同一个地址。最后静置 settleMs。 */
    async resetTop({ settleMs = 250, timeoutMs = 8000, quietMs = 450 } = {}) {
      await fx.scrollTop(0);
      const started = Date.now();
      let stable = 0, last = null;
      while (Date.now() - started < timeoutMs) {
        last = await fx.state();
        stable = last.st === 0 && last.sp === 0 && last.topPresented ? stable + 1 : 0;
        if (stable >= 2) break;
        await sleep(100);
      }
      // 刻度静止：滚动总高连续 quietMs 不变、分批重估不在途、仍在顶部
      let quietSince = Date.now(), lastSh = last?.sh ?? null, cursor = last?.reestimateCursor ?? null;
      while (Date.now() - started < timeoutMs && Date.now() - quietSince < quietMs) {
        await sleep(100);
        const s = await fx.state();
        if (s.sh !== lastSh || s.reestimateCursor !== -1 || s.st !== 0) { quietSince = Date.now(); lastSh = s.sh; cursor = s.reestimateCursor; }
      }
      await sleep(settleMs);
      return { ok: stable >= 2 && Date.now() - quietSince >= quietMs, waitedMs: Date.now() - started, quietMs, cursor, state: await fx.state() };
    },
    /**
     * 一次跳转取证：复位到顶 → arm（开始逐帧记录）→ 真实输入 → 采到 horizonMs。
     * inputKind = 'click'：在整数像素上按下 / 松开（中段是标记中心所在的像素行，首帧按点到的地址核对）；
     * 'drag'：从轨道上部按住拖到末端像素再松开；'ratio'：不经鼠标，按标记中心的精确比例走地图同一条落位路径（晚到出图场景：
     * 要让标记上方的图片落在视口顶之上，整像素的点击做不到——一条轨道像素约合一千正文像素）。
     * wheel = true：落位后立刻在正文上发一笔向上的滚轮（立即反向）。
     */
    async jump({ target, inputKind = 'click', wheel = false, settleMs, armMs = 150, horizonMs = 2150 }) {
      const top = await fx.resetTop({ settleMs });
      const armed = await fx.arm();
      await sleep(armMs);
      const point = await fx.point(target);
      if (!point.ok) { await fx.collect(); return { ok: false, reason: point.reason, top, point }; }
      const wheelAt = await fx.wheelPoint();
      const before = Date.now();
      if (inputKind === 'ratio') {
        const landed = await fx.land(point.ratio);
        if (!landed.ok) { await fx.collect(); return { ok: false, reason: landed.reason, top, point }; }
        point.landedBy = landed;
      } else if (inputKind === 'drag') {
        const t = await fx.track();
        const at = ratio => ({ x: t.x, y: t.top + Math.min(1, Math.max(0, ratio)) * t.height });
        const send = (type, p, button, buttons) => cdp.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button, buttons, pointerType: 'mouse', ...(type === 'mouseMoved' ? {} : { clickCount: 1 }) });
        await send('mouseMoved', at(0.06), 'none', 0);
        await send('mousePressed', at(0.06), 'left', 1);
        for (const ratio of [0.3, 0.55, 0.8, 0.95, 1]) { await sleep(40); await send('mouseMoved', at(ratio), 'none', 1); }
        await send('mouseReleased', at(1), 'left', 0);
      } else {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1, pointerType: 'mouse' });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse' });
      }
      if (wheel) await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: Math.round(wheelAt.x), y: Math.round(wheelAt.y), deltaX: 0, deltaY: -240 });
      const dispatched = Date.now();
      await sleep(horizonMs);
      const record = await fx.collect();
      return { ok: true, target, inputKind, wheel, point, top, armed, wall: { before, dispatched }, record, after: await fx.state() };
    },
  };
  return fx;
}

/** Page.startScreencast 截帧：按墙钟留 [from, to] 内的首帧与末帧。 */
export function createNavScreencast(cdp) {
  const frames = [];
  let count = 0;
  const off = cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    count++;
    frames.push({ at: Date.now(), ts: metadata?.timestamp ? metadata.timestamp * 1000 : null, data, device: [metadata?.deviceWidth ?? null, metadata?.deviceHeight ?? null] });
    if (frames.length > 400) frames.splice(0, 100);
    cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
  });
  return {
    async start() { await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, everyNthFrame: 1, maxWidth: 1600, maxHeight: 1000 }); },
    async stop() { off(); await cdp.send('Page.stopScreencast').catch(() => {}); },
    count: () => count,
    /** 输入时刻（墙钟 ms）之后提交的首帧与窗口末帧；没有截帧流时 n = 0。 */
    around(inputWallMs, spanMs = 2300) {
      const at = f => f.ts ?? f.at;
      const inRange = frames.filter(f => at(f) >= inputWallMs - 120 && at(f) <= inputWallMs + spanMs);
      return { n: inRange.length, first: inRange[0] ?? null, last: inRange[inRange.length - 1] ?? null };
    },
  };
}

// ── 判定（纯函数） ─────────────────────────────────────────────────────────────────────────────

/** 这次取证对应的输入：点击取最后一次按下；拖动取最后一次移动（拖动只认最后目标）；按比例落位取最后一次 land。 */
export function navInputOf(inputs, inputKind) {
  const last = type => { let hit = null; for (const item of inputs ?? []) if (item.type === type) hit = item; return hit; };
  if (inputKind === 'ratio') return last('land');
  return inputKind === 'drag' ? (last('move') ?? last('down')) : last('down');
}

/** 首帧核对的目标：鼠标点击（整像素）与按比例落位都看「点到的那个地址所在的块」（landed），拖动与末端看语料标记。 */
export function navFirstTargetKey(target, meta, firstFrame, inputKind = 'click') {
  const byAddress = inputKind === 'click' || inputKind === 'ratio';
  return byAddress && meta?.landed && firstFrame?.landed ? 'landed' : target;
}

/** 第一条 t ≥ 时间点的帧记录下标；没有则 -1。 */
export function navFirstFrame(frames, t) {
  for (let i = 0; i < frames.length; i++) if (frames[i].t >= t) return i;
  return -1;
}

function driftOf(frames, from, to, key) {
  const win = frames.filter(f => f.t >= from && f.t <= to);
  if (!win.length) return { ok: false, evidence: 'no-frames-in-window', n: 0 };
  let ref = null, maxAbs = 0, lost = 0, lastTop = null;
  for (const f of win) {
    const m = f[key];
    if (!m || m.p !== 1) { lost++; continue; }
    if (ref === null) ref = m.top;
    lastTop = m.top;
    maxAbs = Math.max(maxAbs, Math.abs(m.top - ref));
  }
  if (ref === null) return { ok: false, evidence: 'anchor-absent', n: win.length };
  const out = { ref, last: lastTop, maxAbs: +maxAbs.toFixed(2), endAbs: +Math.abs(lastTop - ref).toFixed(2), lost, n: win.length };
  if (lost) return { ...out, ok: false, reason: 'lost' };
  if (maxAbs > NAV_CRITERIA.driftMaxPx) return { ...out, ok: false, reason: 'drift' };
  return { ...out, ok: true };
}

function cadenceOf(frames, from, to) {
  const gaps = [];
  for (let i = 1; i < frames.length; i++) if (frames[i].t >= from && frames[i].t <= to) gaps.push(+(frames[i].t - frames[i - 1].t).toFixed(1));
  if (!gaps.length) return null;
  const sorted = [...gaps].sort((a, b) => a - b);
  return { n: gaps.length, median: sorted[Math.floor(sorted.length / 2)], max: sorted[sorted.length - 1] };
}

/**
 * 一次跳转取证的判定。opts = { target: 'mid' | 'end' | 'late', inputKind, wheel, late, flushMode }。
 * 返回 { verdict: 'PASS' | 'FAIL' | 'INSUFFICIENT', reasons（判定的缺陷）, evidence（缺的证据）, first, anchor, end, wheel, late, cadence }。
 * 缺陷优先：只要量到了确定的缺陷就判 FAIL；没有缺陷但证据不全才判 INSUFFICIENT
 * （证据不全包括：没有帧、没有输入时间戳、输入后没有帧、输入前没启动、首个读数前有无读数的帧、首帧没有覆盖采样、锚点窗口没有帧……）。
 */
export function analyzeJump(record, opts = {}) {
  const { target = 'mid', inputKind = 'click', wheel = false, late = false, flushMode = 'scroll-max' } = opts;
  const C = NAV_CRITERIA;
  const reasons = [], evidence = [];
  const out = { target, inputKind, wheel, late, reasons, evidence };
  const frames = record?.frames ?? [], inputs = record?.inputs ?? [], armedAt = record?.armedAt ?? 0, meta = record?.meta ?? {};
  const finish = () => { out.verdict = reasons.length ? 'FAIL' : evidence.length ? 'INSUFFICIENT' : 'PASS'; return out; };
  if (!frames.length) { evidence.push('no-frames'); return finish(); }
  const input = navInputOf(inputs, inputKind);
  if (!input) { evidence.push('no-input-stamp'); return finish(); }
  const t0 = input.t;
  out.input = { t: t0, type: input.type, x: input.x, y: input.y, target: input.target, onMap: input.map === 1, wall: meta.timeOrigin ? +(meta.timeOrigin + t0).toFixed(0) : null };
  if (target === 'mid' && inputKind === 'click') out.input.landed = meta?.landed ?? null;
  // 点在地图之外（或页面没报出目标）：这次输入没有走地图跳转，量到的不是地图的落点
  if (input.map !== 1) reasons.push('input:not-on-minimap');
  const pre = frames.filter(f => f.t < t0 && f.t >= armedAt);
  out.frames = { total: frames.length, pre: pre.length };
  const fi = navFirstFrame(frames, t0);
  if (fi < 0) { evidence.push('no-post-input-frame'); return finish(); }
  if (pre.length < C.minPreFrames) evidence.push('no-pre-input-frame');
  const first = frames[fi], after = frames.slice(fi);
  const gapBefore = fi > 0 ? +(first.t - frames[fi - 1].t).toFixed(1) : null;
  out.frames.post = after.length;
  out.frames.firstDelay = +(first.t - t0).toFixed(1);
  out.frames.gapBefore = gapBefore;
  out.frames.firstFrameTime = first.ft ?? null;
  // 输入之后、首个读数之前有过帧时钟走了却没读到数的帧：那些帧画的是什么无从知道（无法区分首次呈现）
  out.frames.unsampledBeforeFirst = (first.gaps ?? []).filter(ft => ft >= t0).length;
  if (out.frames.unsampledBeforeFirst) evidence.push('first-frame:unsampled-frame');
  out.cadence = cadenceOf(frames, t0 - 300, t0 + C.horizonMs + 300);

  // ① 首帧（布局后的读数 = 这一帧要画上去的版面）：目标正文在、视口里没有合并占位 / 占位块、不是空白帧、目标块整段在视口内。
  //    中段的整数像素点击：目标是点到的那个地址所在的块——点到的位置（块顶 + 块内偏移）要在视口顶（≤1px），块有一段在视口里；
  //    语料标记可能落在视口之外（一条轨道像素约合一千正文像素），那是点击本身的粒度，不是落点的缺陷（见文件头）。
  const targetKey = navFirstTargetKey(target, meta, first, inputKind);
  const m = first[targetKey];
  const hasText = !!(m && m.p === 1 && m.text === 1);
  const spacer = first.sp || 0;
  const landed = meta?.landed ?? null;
  const inView = targetKey === 'landed'
    ? hasText && Math.abs(m.top + landed.offset) <= 1 && m.bottom > 0 && m.top < first.ch
    : hasText && m.top >= -1 && m.bottom <= first.ch + 1;
  out.first = { f: first.f, ft: first.ft ?? null, dt: +(first.t - t0).toFixed(1), st: first.st, key: targetKey, landed, present: !!m && m.p === 1, text: hasText, top: m?.top ?? null, bottom: m?.bottom ?? null, h: m?.h ?? null,
    spacer, ch: first.ch, sh: first.sh, gap: first.sh - first.ch - first.st, gen: first.gen, pre: first.pre ?? null };
  // 输入后第一帧的视口覆盖（帧精确的命中采样；记录器在同一帧布局之后采的）。按帧号取，取不到不冒领
  const cov = record?.cov?.[first.f] ?? (record?.first && record.first.f === first.f ? record.first : null) ?? null;
  const placeholderShare = cov ? +(cov.placeholder + cov.spacer).toFixed(3) : 0;
  out.first.coverage = cov;
  out.first.placeholderShare = placeholderShare;
  out.first.blank = cov ? cov.blank : null;
  out.first.clean = hasText && spacer <= C.spacerMaxPx && placeholderShare <= C.placeholderMaxShare && (cov ? cov.blank <= C.blankMaxShare : true);
  out.first.inViewport = inView;
  out.coverageEnd = record?.coverageEnd ?? null;
  if (!hasText) reasons.push('first-frame:no-target');
  if (spacer > C.spacerMaxPx || placeholderShare > C.placeholderMaxShare) reasons.push('first-frame:placeholder-in-viewport');
  if (cov && cov.blank > C.blankMaxShare) reasons.push('first-frame:mostly-blank');
  if (!cov) evidence.push('first-frame:coverage-missing');
  if (hasText && !inView) reasons.push('first-frame:target-outside-viewport');
  if (inputKind !== 'drag' && target !== 'end' && targetKey !== 'landed') evidence.push('first-frame:landed-address-missing');

  // 立即反向滚轮：新输入之前的读数只量到滚轮为止，之后归滚轮段判定（见 ④）
  const wheelInput = wheel ? (inputs ?? []).find(item => item.type === 'wheel' && item.t >= t0) ?? null : null;
  const wheelAt = wheelInput ? wheelInput.t : Infinity;
  const horizon = Math.min(t0 + C.horizonMs + 120, wheelAt);

  // ② 停手 400–2000 ms 的锚点位移（锚点 = 目标标记顶边）；带反向滚轮时这一段没有意义，由 ④ 量滚轮之后的位移
  if (!wheel) {
    const drift = driftOf(after, t0 + C.anchorMs, horizon, target);
    out.anchor = drift;
    if (!drift.ok) { if (drift.evidence) evidence.push('anchor:' + drift.evidence); else reasons.push('anchor:' + drift.reason); }
  }
  // 停手后的沉降（语料标记顶边相对首帧）：首帧就该是落定后的版面，400 ms 之后不该再挪
  const at400 = after.find(f => f.t >= t0 + C.anchorMs);
  const lastFrame = after[after.length - 1];
  out.settle = first[target]?.p === 1 && at400?.[target]?.p === 1 ? +(at400[target].top - first[target].top).toFixed(2) : null;
  out.settleFromFirstToLast = first[target]?.p === 1 && lastFrame?.[target]?.p === 1 ? +(lastFrame[target].top - first[target].top).toFixed(2) : null;

  // ③ 末端：缺省 scroll-max——滚动位置到底且在窗口内一直保持（离文档底 ≤ 判据像素；末块完整可见由首帧内容判定保证，
  //    正文尾部的阅读内边距属刻意设计）；对照口径 block-bottom = 末块底边贴齐视口底边。
  if (target === 'end') {
    const win = after.filter(f => f.t <= horizon);
    const bottoms = win.filter(f => f.end?.p === 1).map(f => +(f.end.bottom - f.ch).toFixed(2));
    const gaps = win.map(f => +(f.sh - f.ch - f.st).toFixed(1));
    out.end = {
      firstBottomDiff: m?.p === 1 ? +(m.bottom - first.ch).toFixed(2) : null,
      maxAbsBottom: bottoms.length ? Math.max(...bottoms.map(Math.abs)) : null,
      presentFrames: bottoms.length, windowFrames: win.length,
      firstGap: +(first.sh - first.ch - first.st).toFixed(1),
      maxGap: Math.max(...gaps), minGap: Math.min(...gaps),
      prosePaddingBottom: meta.prosePaddingBottom ?? null,
    };
    const flushOk = flushMode === 'scroll-max'
      ? out.end.maxGap <= C.flushMaxPx
      : bottoms.length === win.length && out.end.maxAbsBottom <= C.flushMaxPx;
    if (!flushOk) reasons.push(flushMode === 'scroll-max' ? 'end:not-scrolled-to-max' : 'end:not-flush');
  }

  // ④ 立即反向滚轮：新输入接管（滚动位置离开落点）、贴底取消、之后不回漂
  if (wheel) {
    const w = wheelInput;
    if (!w) evidence.push('wheel:no-stamp');
    else {
      const wi = navFirstFrame(frames, w.t);
      if (wi < 0) evidence.push('wheel:no-post-frame');
      else {
        const wAfter = frames.slice(wi);
        const landingSt = Math.max(first.st, ...after.filter(f => f.t < w.t).map(f => f.st));
        const final = wAfter[wAfter.length - 1];
        // 新输入是否接管看滚轮后紧接着的帧（给它两三帧生效）：落点会触发一轮分批重估，滚动位置随估算改写、
        // 眼前的内容由锚点保持不动——停手之后的滚动位置已经不说明滚轮有没有生效（真机：滚轮后内容挪了 240px，
        // 重估把滚动位置改了八千像素）。内容跟着滚轮挪了同样算接管。
        const preWheel = frames[wi - 1] ?? null;
        const applied = wAfter.find(f => f.t >= w.t + 80) ?? final;
        const moved = +(landingSt - applied.st).toFixed(1);
        const movedContent = preWheel?.[target]?.p === 1 && applied?.[target]?.p === 1 ? +Math.abs(applied[target].top - preWheel[target].top).toFixed(1) : null;
        out.wheel = { dt: +(w.t - t0).toFixed(1), dy: w.dy, landingSt, appliedAt: +(applied.t - w.t).toFixed(1), appliedSt: applied.st, moved, movedContent, finalSt: final.st, finalGap: +(final.sh - final.ch - final.st).toFixed(1) };
        // 「送达」看事件命中了什么：命中滚动容器 / 正文却位置与内容都不动，是产品把输入吞了（not-applied）；
        // 命中的是没有类名的容器（事件没落到可滚动区域），是输入未送达（证据不足）。两者在帧记录上长得一样，只有命中目标能区分。
        const hitNothing = w.target === '' || w.target == null;
        const nothingMoved = moved === 0 && movedContent !== null && movedContent === 0;
        const delivered = !(hitNothing && nothingMoved);
        // 未送达（事件没落到滚动容器）时不再判 not-applied / re-pinned：那两条是「输入送达却被吞掉 / 被贴底拉回」的产品缺陷判据
        if (!delivered) evidence.push('wheel:not-delivered');
        else {
          if (moved < C.wheelMinMovePx && !(movedContent >= C.wheelMinMovePx)) reasons.push('wheel:not-applied');
          if (target === 'end' && final.sh - final.ch - final.st <= C.flushMaxPx) reasons.push('wheel:re-pinned-end');
        }
        // 未送达时随后的锚点「漂移」是量具拿滚轮后首帧当参考、把落位补偿的余量记成了漂移——不再叠加漂移判负
        const wd = driftOf(wAfter, w.t + C.anchorMs, w.t + C.horizonMs + 120, target);
        out.wheel.drift = wd;
        if (!delivered) { /* 已按证据不足登记，不再叠加漂移判负 */ }
        else if (!wd.ok) { if (wd.evidence) evidence.push('wheel:' + wd.evidence); else reasons.push('wheel:' + wd.reason); }
      }
    }
  }

  // ⑤ 晚到出图：停手后图片 / 公式块的高度在 400–2000 ms 窗口内确实变了（否则这次没验到晚到），锚点仍不漂（②已判）
  if (late) {
    const a = after.find(f => f.t >= t0 + C.anchorMs);
    const b = lastFrame;
    const imgGrow = +(((b?.lh?.img ?? 0) - (a?.lh?.img ?? 0))).toFixed(1);
    const mathGrow = +(((b?.lh?.math ?? 0) - (a?.lh?.math ?? 0))).toFixed(1);
    out.late = { imgH400: a?.lh?.img ?? null, imgH2000: b?.lh?.img ?? null, mathH400: a?.lh?.math ?? null, mathH2000: b?.lh?.math ?? null, imgGrow, mathGrow,
      loaded2000: b?.lh?.loaded ?? null, mathState2000: b?.lh?.mathState ?? null };
    if (!(imgGrow > 1 || mathGrow > 1)) evidence.push('late:not-exercised');
  }
  return finish();
}

/** 一组取证的汇总：各态计数、首帧空白次数、最大位移、末端最大底边差、帧节律。 */
export function summarizeJumps(items) {
  const sum = { n: items.length, pass: 0, fail: 0, insufficient: 0, blankFirst: 0, outsideViewport: 0, coverageMissing: 0, unsampled: 0, maxDrift: 0, maxEndBottomAbs: 0, maxSettle: 0,
    firstDelayMax: 0, gapBeforeMax: 0, reasons: {} };
  for (const item of items) {
    const a = item.analysis ?? item;
    sum[a.verdict === 'PASS' ? 'pass' : a.verdict === 'FAIL' ? 'fail' : 'insufficient']++;
    if (a.first && !a.first.clean) sum.blankFirst++;
    if (a.first && !a.first.inViewport) sum.outsideViewport++;
    if (a.first && !a.first.coverage) sum.coverageMissing++;
    if (a.frames?.unsampledBeforeFirst) sum.unsampled++;
    if (Number.isFinite(a.anchor?.maxAbs)) sum.maxDrift = Math.max(sum.maxDrift, a.anchor.maxAbs);
    if (Number.isFinite(a.end?.maxAbsBottom)) sum.maxEndBottomAbs = Math.max(sum.maxEndBottomAbs, a.end.maxAbsBottom);
    if (Number.isFinite(a.settle)) sum.maxSettle = Math.max(sum.maxSettle, Math.abs(a.settle));
    if (Number.isFinite(a.frames?.firstDelay)) sum.firstDelayMax = Math.max(sum.firstDelayMax, a.frames.firstDelay);
    if (Number.isFinite(a.frames?.gapBefore)) sum.gapBeforeMax = Math.max(sum.gapBeforeMax, a.frames.gapBefore);
    for (const key of [...(a.reasons ?? []), ...(a.evidence ?? [])]) sum.reasons[key] = (sum.reasons[key] ?? 0) + 1;
  }
  return sum;
}
