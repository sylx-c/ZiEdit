/**
 * Markdown 渲染面的右轨适配器（右轨为界面自带能力）。
 *
 * 渲染预览与即时渲染共用同一个滚动容器，本适配器把它包装成缩略图组件的「渲染面协议」：
 * 地图、视口框与落点共用一份排版快照，条纹按快照高度在纵向刻度上反查文档结构。
 *
 * 取样与刻度：
 *  - 摘要取自不可变的 PM 文档节点：顶层块展开到代码行、列表项（含嵌套）、表格行等子块，与页面是否呈现无关——
 *    窗口外的块是合并占位、页面里没有文字时地图照样有内容。缩进与长度在折叠空白之前计算。
 *  - 节点对象是缓存键：内容变了就是新对象，只有变更的分支重新提取行；每块的行数与每行的字符数都有上限。
 *  - 纵向刻度是块布局表（窗口控制器登记的块顶前缀与块高），文档未窗口化时退回页面顶层元素的实测几何。
 *    采样高度、视口框与按比例落点读的是同一份快照的 height / top / viewport。
 *  - 全程不调用 getMarkdown()、sourceAnchorLine()、getContent() 等全文序列化入口（一次就是整篇解析）。
 *  - 页面几何按块记忆化：一次重建内每块至多读一次；布局表刻度下不读页面几何。
 *  - overview() 在组件写入任何样式之前被调用，实现里不写页面（V2）。
 *  - 按比例定位（「点击、拖动与迟到的排版」第 2 步）：组件给出当前快照与 [0,1] 比例，
 *    版次已变就按当前快照重建刻度，再把比例反查成模型地址（块、子块行、块内偏移）交给窗口控制器在同一任务里
 *    同步换入并定位——第一次绘制就已有目标正文；比例 1 是文末。窗口没接管（短文）时按像素自然滚动。
 *
 * 依赖方向：只从 common/rail-surface、common/rail-samples 与 common/user-scroll 引入；不引用 CodeMirror 与
 * text-view/（源码契约回归锁 tests/ac-perf3-boot-codemirror-lazy.test.ts）。窗口控制器按结构类型传入，不在这里引入窗口模块。
 */
import type { Node as MarkdownNode } from 'prosemirror-model';
import type { MarkdownKernel } from './kernel';
import type { MinimapAdapter, MinimapSampleKind, OverviewSample, RailScrollSurface, ScrollLayoutSnapshot } from '../../common/rail-surface';
import { MAX_SAMPLES, TAB_WIDTH, summarizeLine } from '../../common/rail-samples';
import { markUserScroll } from '../../common/user-scroll';

/** 结构行：采样单元，对应 MinimapAbstractSample 的块 / 子块 / 位置地址。
 *  sub 是顶层块的直接子块序号（代码行、列表项、表格行；嵌套列表项沿用所属项），offset 是行起点相对块内容起点的偏移，
 *  二者随节点缓存——节点在文档里的绝对位置由适配器按当前文档另算。 */
export interface PmRailRow {
  kind: MinimapSampleKind;
  /** 缩进层级：顶层块 0，列表项按嵌套深度 1、2……（每级 TAB_WIDTH 列） */
  depth: number;
  sub: number;
  offset: number;
  /** 有界原文（不折叠空白） */
  text: string;
}

/** 每块提取的行数上限，与一张地图的样本数相同：更长的代码块、列表与表格按等距行取样 */
export const MAX_ROWS_PER_BLOCK = MAX_SAMPLES;
/** 每行提取的字符上限：超出满宽的长度不再影响绘制 */
export const TEXT_LIMIT = 240;
/** 图片段落的结构标记 */
const IMAGE_MARKER = '[image]';
const CODE_BLOCKS = new Set(['code_block', 'raw_block']);
const LISTS = new Set(['bullet_list', 'ordered_list']);
/** 没有可读文字的顶层块：画成无色短点。目录不在此列——它在页面上是标题列表，按正文行计。 */
const BLANK_BLOCKS = new Set(['math_block', 'mermaid_block', 'horizontal_rule', 'front_matter']);

/** 至多 MAX_ROWS_PER_BLOCK 个等距下标（取各段中点）：首尾必取、升序不重复 */
function sampledIndices(count: number): number[] {
  if (count <= MAX_ROWS_PER_BLOCK) return Array.from({ length: count }, (_, index) => index);
  const picked: number[] = [];
  for (let k = 0; k < MAX_ROWS_PER_BLOCK; k++) {
    picked.push(Math.min(count - 1, Math.floor(((k + 0.5) * count) / MAX_ROWS_PER_BLOCK)));
  }
  return picked;
}

/** 节点的有界原文：子树不长时直接取文本，否则按子节点累加到上限为止；不折叠空白，原子节点（图片、公式）没有文字 */
function boundedText(node: MarkdownNode, limit: number = TEXT_LIMIT): string {
  if (node.content.size <= limit) return node.textContent;
  const parts: string[] = [];
  let length = 0;
  for (let i = 0; i < node.childCount && length < limit; i++) {
    const part = boundedText(node.child(i), limit - length);
    parts.push(part);
    length += part.length;
  }
  return parts.join(node.isTextblock ? '' : ' ').slice(0, limit);
}

/** 代码块按分行：先数换行，再按等距取至多 MAX_ROWS_PER_BLOCK 行，每行截到 TEXT_LIMIT 字符 */
function codeRows(node: MarkdownNode): PmRailRow[] {
  const text = node.textContent;
  let lines = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
  const rows: PmRailRow[] = [];
  let start = 0;
  let line = 0;
  for (const target of sampledIndices(lines)) {
    while (line < target) {
      start = text.indexOf('\n', start) + 1; // 目标行号小于总行数，前面必有换行
      line++;
    }
    const end = text.indexOf('\n', start);
    rows.push({ kind: 'code', depth: 0, sub: line, offset: start, text: text.slice(start, end < 0 ? text.length : end).slice(0, TEXT_LIMIT) });
  }
  return rows;
}

/** 列表项展开：项内的非列表子块各一行，嵌套列表再展开一层（缩进深度加一）。base 是项内容起点相对块内容起点的偏移。 */
function listRows(item: MarkdownNode, sub: number, depth: number, base: number, out: PmRailRow[]): void {
  let at = base;
  for (let i = 0; i < item.childCount; i++) {
    const child = item.child(i);
    if (LISTS.has(child.type.name)) {
      let nested = at + 1;
      for (let j = 0; j < child.childCount; j++) {
        const inner = child.child(j);
        listRows(inner, sub, depth + 1, nested, out);
        nested += inner.nodeSize;
      }
    } else {
      out.push({ kind: 'list', depth, sub, offset: at, text: boundedText(child) });
    }
    at += child.nodeSize;
  }
}

/** 表格按行：各单元格的文字以单空格相连 */
function tableRows(node: MarkdownNode): PmRailRow[] {
  const picked = sampledIndices(node.childCount);
  const rows: PmRailRow[] = [];
  let offset = 0;
  let next = 0;
  for (let i = 0; i < node.childCount && next < picked.length; i++) {
    const row = node.child(i);
    if (picked[next] === i) {
      const cells: string[] = [];
      for (let j = 0; j < row.childCount; j++) cells.push(boundedText(row.child(j)));
      rows.push({ kind: 'table', depth: 0, sub: i, offset, text: cells.join(' ').slice(0, TEXT_LIMIT) });
      next++;
    }
    offset += row.nodeSize;
  }
  return rows;
}

/** 顶层块的结构行（的映射表）：代码分行、列表按项（含嵌套）、表格按行、图片段落是结构标记，其余块各一行。 */
export function buildRailRows(node: MarkdownNode): PmRailRow[] {
  const name = node.type.name;
  if (CODE_BLOCKS.has(name)) return codeRows(node);
  if (name === 'table') return tableRows(node);
  if (LISTS.has(name)) {
    const picked = sampledIndices(node.childCount);
    const rows: PmRailRow[] = [];
    let offset = 0;
    let next = 0;
    for (let i = 0; i < node.childCount && next < picked.length; i++) {
      const item = node.child(i);
      if (picked[next] === i) {
        listRows(item, i, 1, offset + 1, rows);
        next++;
      }
      offset += item.nodeSize;
    }
    return rows.length > MAX_ROWS_PER_BLOCK ? sampledIndices(rows.length).map(index => rows[index]!) : rows;
  }
  const image = name === 'paragraph' && node.childCount === 1 && node.firstChild!.type.name === 'image';
  const kind: MinimapSampleKind = image ? 'image' : BLANK_BLOCKS.has(name) ? '' : name === 'heading' ? 'heading' : 'text';
  return [{ kind, depth: 0, sub: 0, offset: 0, text: image ? IMAGE_MARKER : kind === '' ? '' : boundedText(node) }];
}

/** 比例落点交给窗口控制器的模型地址：顶层块序号、定子块的文档位置（带二级窗口的容器里是目标所在的行 / 项）
 *  与块内偏移（px）；'end' 是文末（贴底并保持）。 */
export type PmRailTarget = { index: number; position: number; offset: number } | 'end';

/** 布局表读取口：窗口控制器的公共子集（按结构类型匹配）。isActive 为真时块顶前缀与块高有效——
 *  窗口外的块是估算值、窗口里的是实测值；文档未窗口化时适配器退回页面几何。 */
export interface PmRailLayout {
  readonly isActive: boolean;
  /** 排版代次：排版环境（字号、宽度）变化时前进，换窗不前进；进快照的版本键（缺省 0） */
  readonly layoutEpoch?: number;
  /** 第 index 块顶边在文档坐标里的位置（第 0 块顶边为 0，px） */
  blockTop(index: number): number;
  /** 第 index 块当前登记的高度（不含其后的间隙，px） */
  blockHeight(index: number): number;
  /** 窗口开启时的落位口：同一任务里换入目标块与子块、按真实偏移定位，'end' 贴到文末；缺省时按像素比例滚动 */
  revealAddress?(target: PmRailTarget): void;
}

/** 建一个渲染面的右轨适配器。内核未挂载时采样为空行，不报错。 */
export function createPmRailAdapter(scroller: HTMLElement, kernel: MarkdownKernel, layout?: PmRailLayout): MinimapAdapter {
  /** 行缓存只以节点对象为键：节点是不可变值，内容变了就是新对象，缓存天然失效 */
  const rowsCache = new WeakMap<MarkdownNode, PmRailRow[]>();
  let version = 0;
  let lastDoc: MarkdownNode | undefined;
  let lastHeight = -1;
  let lastWidth = -1;
  let lastActive: boolean | undefined;
  let lastEpoch = 0;
  let builtVersion = -1;
  /** 顶层块索引：节点与其起点（文档位置）；只随文档对象重建 */
  let blocks: Array<{ node: MarkdownNode; from: number }> = [];
  let blocksDoc: MarkdownNode | undefined;
  /** 纵向刻度上可定位的块：页面几何刻度下元素缺失的块不在其中；几何按块记忆化。布局表刻度不用它（现读现算） */
  type Scaled = { index: number; el?: HTMLElement; top?: number; height?: number };
  let scale: Scaled[] = [];
  /** 刻度上的块数：布局表刻度下就是顶层块数；页面几何刻度下是 scale 的长度 */
  let scaledCount = 0;
  let tableMode = false;
  /** 第 0 块顶边相对滚动内容顶边的偏移 */
  let origin = 0;

  /** 第 k 个刻度块的顶边与高度（滚动内容坐标）。布局表刻度每次都从表里读（前缀和是对数时间的），不记忆：
   *  总一一变版次就前进，记忆下来的马上作废；页面几何刻度贵，首次用到时读一次，之后沿用 */
  const measure = (k: number): Scaled => {
    if (tableMode) return { index: k, top: layout!.blockTop(k) + origin, height: layout!.blockHeight(k) };
    const entry = scale[k]!;
    if (entry.top !== undefined) return entry;
    const rect = entry.el!.getBoundingClientRect();
    entry.height = rect.height;
    const top = rect.top - (scroller.getBoundingClientRect().top - scroller.scrollTop);
    // 量不到时沿用前一块，保持刻度单调
    entry.top = Number.isFinite(top) ? top : k > 0 ? measure(k - 1).top! : 0;
    return entry;
  };

  /** 纵向位置 y（滚动内容坐标）落在哪一块及其内部比例：最后一个顶边不晚于 y 的刻度块；首个块之前的留白返回 null */
  const blockAt = (y: number): { index: number; ratio: number } | null => {
    if (!scaledCount || y < measure(0).top!) return null;
    let low = 0;
    let high = scaledCount - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (measure(middle).top! <= y) low = middle;
      else high = middle - 1;
    }
    const hit = measure(low);
    const height = hit.height ?? 0;
    return { index: hit.index, ratio: height > 0 ? Math.min(1, Math.max(0, (y - hit.top!) / height)) : 1 };
  };

  const rowsOf = (index: number): PmRailRow[] => {
    const node = blocks[index]!.node;
    let rows = rowsCache.get(node);
    if (!rows) {
      rows = buildRailRows(node);
      rowsCache.set(node, rows);
    }
    return rows;
  };

  /** 按快照版次对齐索引与刻度：只做文档树的按序对位，行摘要随节点缓存，几何用到时才读 */
  const rebuild = (snapshotVersion: number): void => {
    builtVersion = snapshotVersion;
    const view = kernel.view;
    if (!view) return;
    const doc = view.state.doc;
    // 顶层块与起点只随文档对象变。版次还会因总高、宽度、排版代次而前进——万块文档每换一次窗总高都变，
    // 逐版重建就是每次十几万个对象（拖到文末后的分批重估里，重建与随之而来的回收占去了两成的主线程时间）
    if (doc !== blocksDoc) {
      blocksDoc = doc;
      blocks = [];
      // 顶层块的起始位置 = 前面各块的 nodeSize 之和（nodeSize 已含开、闭两个位置）；每块再多加 1 会让中后段块的地址整体后移「块序号」个位置
      let from = 0;
      for (let i = 0; i < doc.childCount; i++) {
        const node = doc.child(i);
        blocks.push({ node, from });
        from += node.nodeSize;
      }
    }
    tableMode = layout?.isActive === true;
    scale = [];
    scaledCount = 0;
    if (tableMode) {
      // 布局表刻度：块位置取窗口控制器登记的前缀，原点是阅读栏上内边距（与控制器同一坐标定义）；不读页面几何
      origin = parseFloat(getComputedStyle(view.dom).paddingTop) || 0;
      scaledCount = blocks.length;
      return;
    }
    // 页面刻度（整篇呈现）：顶层对位——用首个顶层块探测页面子元素的下标偏移（与标题停靠点的做法相同）
    const children = view.dom.children;
    const probe = children.length ? view.nodeDOM(0) : null;
    const offset = probe ? Array.prototype.indexOf.call(children, probe) : -1;
    if (offset < 0) return; // 探测不到：没有刻度，采样全部返回空行
    origin = 0;
    blocks.forEach((block, index) => {
      const el = children.length === blocks.length ? children[index + offset] : view.nodeDOM(block.from + 1);
      if (el instanceof HTMLElement) scale.push({ index, el });
    });
    scaledCount = scale.length;
  };

  const surface: RailScrollSurface = {
    element: scroller,
    snapshot: (): ScrollLayoutSnapshot => {
      // 版本键：文档对象、内容总高、可视宽、布局表是否在用与排版代次，任一相对上次变化则加 1；仅滚动不递增（V1）
      const doc = kernel.view?.state.doc;
      const height = scroller.scrollHeight;
      const width = scroller.clientWidth;
      const active = layout?.isActive === true;
      const epoch = layout?.layoutEpoch ?? 0;
      if (doc !== lastDoc || height !== lastHeight || width !== lastWidth || active !== lastActive || epoch !== lastEpoch) {
        lastDoc = doc;
        lastHeight = height;
        lastWidth = width;
        lastActive = active;
        lastEpoch = epoch;
        version++;
      }
      return { version, top: scroller.scrollTop, height, viewport: scroller.clientHeight };
    },
    scrollTo: (top: number) => {
      markUserScroll(scroller); // 程序化滚动的发起方必须先登记用户意图（common/user-scroll 的约定）
      // 目标落在可滚动范围的最底（滚动条拇指拖到轨道末端、滚轮越过了文末）：交给窗口控制器呈现文末并贴底。
      // 窗口外的高度是估的：只按像素落在最底，换窗量准的块会改总高，按参照块保位的补偿就带着视口离开文末
      //（四万块的文档拖到底，停手时离文末还差上万像素）。
      if (layout?.isActive === true && top >= scroller.scrollHeight - scroller.clientHeight) { layout.revealAddress?.('end'); return; }
      scroller.scrollTop = Math.max(0, top);
    },
    /** 比例 → 绘时刻度上的纵向位置 → 块序号与块内比例 → 模型地址（首个块之前的留白没有地址）。
     *  子块按比例近似：代码行精确（行高一致），列表 / 表格取比例落在的那一项。 */
    scrollToRatio: (ratio, snapshot) => {
      if (!Number.isFinite(ratio)) return;
      const clamped = Math.min(1, Math.max(0, ratio)); // 拖出边界钳位（组件已钳，这里是协议的兜底）
      markUserScroll(scroller); // 地图是导航：与缩略图点击同一约定，先登记用户意图
      // 绘制版次 ≠ 当前版次（文档、总高、宽度、排版环境变了）：按当前快照重建刻度再映射
      if (snapshot.version !== builtVersion) rebuild(snapshot.version);
      const navigate = tableMode && layout ? layout.revealAddress?.bind(layout) : undefined;
      if (clamped >= 1) {
        // 触到底边：窗口开着时贴到文末并保持；整篇呈现时滚到可滚动范围的最底
        if (navigate) navigate('end');
        else surface.scrollTo(scroller.scrollHeight - scroller.clientHeight);
        return;
      }
      // 窗口没接管（短文自然滚动），或落在首个块之前的留白：按像素滚动
      const hit = navigate ? blockAt(clamped * snapshot.height) : null;
      if (!navigate || !hit) {
        surface.scrollTo(clamped * snapshot.height);
        return;
      }
      // 上一块底边之后的空隙归下一块：落点是下一块的顶边——拖过块界时内容连续滚动，不在空隙里停住
      const index = hit.ratio >= 1 && hit.index + 1 < blocks.length ? hit.index + 1 : hit.index;
      const within = index === hit.index ? hit.ratio : 0;
      const rows = rowsOf(index);
      const row = rows[Math.min(rows.length - 1, Math.floor(within * rows.length))]!;
      navigate({ index, position: blocks[index]!.from + 1 + row.offset, offset: within * layout!.blockHeight(index) });
    },
    overview: (count, snapshot): OverviewSample[] => {
      if (snapshot.version !== builtVersion) rebuild(snapshot.version);
      const revision = kernel.revision;
      const samples: OverviewSample[] = [];
      for (let i = 0; i < count; i++) {
        // 刻度只认快照：采样高度取 snapshot.height，与视口框、按比例落点同一份刻度。
        // 按比例落点的反查同此：y = 比例 × height → blockAt → 块序号与块内比例 → blocks[块].from + 1 + 行偏移
        const hit = blockAt(((i + 0.5) / count) * snapshot.height);
        if (!hit) {
          samples.push({ indent: 0, cols: 0 }); // 首个块之前的留白：空行，不是文档地址
          continue;
        }
        const rows = rowsOf(hit.index);
        const row = rows[Math.min(rows.length - 1, Math.floor(hit.ratio * rows.length))]!;
        const sample = summarizeLine({ line: 0, text: row.text, revision, kind: row.kind });
        sample.address = { block: hit.index, sub: row.sub, pos: blocks[hit.index]!.from + 1 + row.offset };
        sample.indent += row.depth * TAB_WIDTH; // 列表项按嵌套深度缩进
        samples.push(sample);
      }
      return samples;
    },
  };
  return {
    surface,
    scrollTop: () => scroller.scrollTop,
    scrollHeight: () => scroller.scrollHeight,
    clientHeight: () => scroller.clientHeight,
    scrollTo: surface.scrollTo,
    // 自绘滚动条拇指（Minimap）按 adapter.scrollToRatio 定位，只给 surface 实现的话会退化成像素 scrollTop：
    // 大跨度拖动就变成「先盲跳滚动位置，再让滚动事件里的对齐补换窗」，把换窗与整段滚动跳变挤进同一个任务。
    // 与地图点击同一条按比例落点路径：先换入目标块并按实测偏移落位（ BlockWindow.revealAddress ）。
    scrollToRatio: (ratio: number) => surface.scrollToRatio?.(ratio, surface.snapshot()),
    totalLines: () => 1,
    lineText: () => undefined,
    contentElement: () => kernel.view?.dom ?? null,
  };
}
