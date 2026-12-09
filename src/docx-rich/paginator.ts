// docx-rich —— 渲染后块级自动分页。
// docx-preview 仅在文档带 Word 分页缓存（w:lastRenderedPageBreak）时才会拆出多张 section；
// 连续正文的长文档会退化成一张无限高的纸。这里在渲染完成、缩放应用之前，按块高度把
// 超页高的 section 拆成独立纸张：读阶段一次量完，写阶段只做 appendChild 搬迁，
// 保留原有节点身份（大纲 / 全文查找 / 书签仍指向同一批节点）。
import { clamp } from '../common/clamp';

/** 缺省 A4 纸高（96dpi）；docx-preview 写了 section 自身高度时以它为准。 */
const A4_PAGE_HEIGHT = 1122.5;
const A4_ASPECT = 210 / 297;
/** 高度测量与纸张高度的容差，避免亚像素误差把恰好排满的页误判为超页。 */
const PAGE_SLACK = 16;
/** 正文可用高度下限：页眉页脚极端高度时仍要能放下内容。 */
const MIN_BODY_BUDGET = 200;
const MAX_PREVIEW_LINES = 6;
const MIN_PREVIEW_RATIO = 0.2;

const HEADING_SELECTOR = 'h1,h2,h3,h4,h5,h6,[role="heading"],[class*="docx_heading"]';

/** 与 data-model.md §4.2 对齐：一页的 DOM 壳与右轨微缩预览所需的轻量摘要。 */
export interface DocxPageRecord {
  /** 1-based 页码，对应 section[data-page] */
  page: number;
  section: HTMLElement;
  /** width / height（A4 ≈ 0.707） */
  aspectRatio: number;
  label?: string;
  /** 首块渲染行宽比（0.2–1.0），供纯 CSS 版式骨架微缩预览 */
  previewLines: readonly number[];
}

interface BlockMeasure {
  node: HTMLElement;
  /** 所属 <article> 在 section 内的序号，搬迁后仍放回同构的 article 壳 */
  article: number;
  height: number;
  /** 超页高表格：按 tbody > tr 拆页时使用的行与行高（读阶段一次量完） */
  rows?: { nodes: HTMLElement[]; heights: number[] };
}

interface SectionMeasure {
  section: HTMLElement;
  pageHeight: number;
  paddingLeft: number;
  paddingRight: number;
  /** 正文可用高度，保底 MIN_BODY_BUDGET */
  budget: number;
  multicolumn: boolean;
  overTall: boolean;
  articles: HTMLElement[];
  blocks: BlockMeasure[];
}

interface PageShell {
  section: HTMLElement;
  articles: HTMLElement[];
}

/** docx-preview 解析出的文档模型：分页只取正文表格 / 行与行的表头标记。 */
interface DocxModelNode {
  type?: string;
  isHeader?: boolean;
  children?: readonly DocxModelNode[];
}

interface DocxModelDocument {
  documentPart?: { body?: DocxModelNode };
}

/**
 * 把 pageHost 内的 `<section class="docx">` 拆成 1..N 张独立纸张并写入 data-page。
 * 未显式分页符的长文档也会按块高度自然分页；页数永不为 0。
 */
export function paginateDocxSections(pageHost: HTMLElement, model?: unknown): DocxPageRecord[] {
  const sections = Array.from(pageHost.querySelectorAll<HTMLElement>('section.docx'));
  if (!sections.length) return [fallbackPage(pageHost)];

  markTableHeaderRows(pageHost, model);
  const measures = sections.map(measureSection);
  const shells: HTMLElement[] = [];
  for (const measure of measures) {
    if (measure.overTall && measure.blocks.length > 0) {
      const pages = splitSection(measure);
      insertContinuations(measure.section, pages.slice(1));
      for (const page of pages) shells.push(page.section);
    } else {
      shells.push(measure.section);
    }
  }

  return shells.map((section, index) => {
    const page = index + 1;
    section.setAttribute('data-page', String(page));
    return {
      page,
      section,
      aspectRatio: aspectRatioOf(section),
      label: labelOf(section),
      previewLines: previewLinesOf(section),
    };
  });
}

/**
 * 分页前把模型里的表头行落到 DOM：按文档顺序取正文里的 table 与直接 tr，
 * 行数对不上就整张表跳过（宁可不标，也不把标记落到错的行上）。
 */
function markTableHeaderRows(pageHost: HTMLElement, model: unknown): void {
  const body = (model as DocxModelDocument | undefined)?.documentPart?.body;
  const modelTables: DocxModelNode[][] = [];
  const visit = (node: DocxModelNode | undefined): void => {
    if (!node) return;
    if (node.type === 'table') {
      modelTables.push((node.children ?? []).filter(child => child.type === 'row'));
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(body);
  if (!modelTables.length) return;

  const domTables = Array.from(pageHost.querySelectorAll<HTMLTableElement>('article table'));
  const count = Math.min(modelTables.length, domTables.length);
  for (let index = 0; index < count; index++) {
    const modelRows = modelTables[index];
    const domRows = Array.from(domTables[index].rows);
    if (modelRows.length !== domRows.length) continue;
    modelRows.forEach((row, rowIndex) => {
      if (row.isHeader === true) domRows[rowIndex].setAttribute('data-docx-header', '1');
    });
  }
}

function measureSection(section: HTMLElement): SectionMeasure {
  const computed = getComputedStyle(section);
  const pageHeight = pageHeightOf(section, computed);
  // 没有节属性（页面设置）时把缺省页高落到纸上：续表 cloneNode 会继承，
  // 末页也保持完整纸张，不由剩余内容高决定纸形。
  if (!px(section.style.minHeight) && !px(section.style.height) && !px(computed.minHeight)) {
    section.style.minHeight = `${pageHeight}px`;
  }
  const paddingTop = px(computed.paddingTop);
  const paddingBottom = px(computed.paddingBottom);
  const paddingLeft = px(computed.paddingLeft);
  const paddingRight = px(computed.paddingRight);
  const headerHeight = directChildHeight(section, 'HEADER');
  const footerHeight = directChildHeight(section, 'FOOTER');
  const budget = Math.max(
    MIN_BODY_BUDGET,
    pageHeight - paddingTop - paddingBottom - headerHeight - footerHeight,
  );

  const articles = Array.from(section.children).filter(child => child.tagName === 'ARTICLE') as HTMLElement[];
  const multicolumn = columnCountOf(section) > 1 || articles.some(article => columnCountOf(article) > 1);
  const blocks: BlockMeasure[] = [];
  for (let index = 0; index < articles.length; index++) {
    const children = Array.from(articles[index].children) as HTMLElement[];
    for (let child = 0; child < children.length; child++) {
      const node = children[child];
      const height = strideHeight(node, children[child + 1]);
      const block: BlockMeasure = { node, article: index, height };
      if (node.tagName === 'TABLE' && height > budget) {
        const rows = tableRows(node as HTMLTableElement);
        if (rows.length) block.rows = { nodes: rows, heights: rows.map(rectHeight) };
      }
      blocks.push(block);
    }
  }
  const total = blocks.reduce((sum, block) => sum + block.height, 0);
  const overTall = !multicolumn && (section.scrollHeight > pageHeight + PAGE_SLACK || total > budget + PAGE_SLACK);
  return { section, pageHeight, paddingLeft, paddingRight, budget, multicolumn, overTall, articles, blocks };
}

/** 写阶段：只搬迁节点，不再读取布局。 */
function splitSection(measure: SectionMeasure): PageShell[] {
  const pages: PageShell[] = [{ section: measure.section, articles: measure.articles }];
  for (const article of measure.articles) article.replaceChildren();
  let pageIndex = 0;
  let used = 0;
  const current = (): PageShell => pages[pageIndex];
  const nextPage = (): void => {
    pages.push(cloneContinuation(measure.section, measure.articles));
    pageIndex += 1;
    used = 0;
  };

  for (const block of measure.blocks) {
    if (block.rows && block.rows.nodes.length) {
      const { nodes, heights } = block.rows;
      const headerIndexes = nodes
        .map((node, index) => (node.getAttribute('data-docx-header') === '1' ? index : -1))
        .filter(index => index >= 0);
      const headerHeight = headerIndexes.reduce((sum, index) => sum + heights[index], 0);
      const bodyIndexes = nodes.map((_, index) => index).filter(index => !headerIndexes.includes(index));
      if (!bodyIndexes.length) {
        current().articles[block.article].appendChild(tableFragment(block.node as HTMLTableElement, [], headerIndexes.map(index => nodes[index])));
        used = Math.min(measure.budget, used + headerHeight);
        continue;
      }
      let cursor = 0;
      while (cursor < bodyIndexes.length) {
        if (used > 0 && measure.budget - used < headerHeight + heights[bodyIndexes[cursor]]) nextPage();
        const remaining = measure.budget - used - headerHeight;
        let take = 0;
        let sum = 0;
        while (cursor + take < bodyIndexes.length) {
          const height = heights[bodyIndexes[cursor + take]];
          // 单行自身超页时也只放一行，绝不在行内切割。
          if (take > 0 && sum + height > remaining) break;
          sum += height;
          take += 1;
        }
        const moved = bodyIndexes.slice(cursor, cursor + take).map(index => nodes[index]);
        const headers = headerIndexes.map(index => nodes[index]);
        const fragment = tableFragment(block.node as HTMLTableElement, moved, headers);
        current().articles[block.article].appendChild(fragment);
        used = Math.min(measure.budget, used + headerHeight + sum);
        cursor += take;
        if (cursor < bodyIndexes.length) nextPage();
      }
      continue;
    }

    if (used > 0 && used + block.height > measure.budget) nextPage();
    current().articles[block.article].appendChild(block.node);
    used += block.height;
    // 单个超高块独占一页后强制换页，避免后续块继续堆叠在同一页。
    if (block.height > measure.budget) used = measure.budget;
  }
  return pages;
}

/** 续表：克隆表头 / 列组 / 重复表头行，把本页正文行搬进新的 tbody，保证跨页表格仍有表头。 */
function tableFragment(
  table: HTMLTableElement,
  bodyRows: HTMLElement[],
  headerRows: HTMLElement[] = [],
): HTMLTableElement {
  const fragment = table.cloneNode(false) as HTMLTableElement;
  for (const child of Array.from(table.children)) {
    if (child.tagName === 'THEAD' || child.tagName === 'COLGROUP') {
      fragment.appendChild(child.cloneNode(true));
    }
  }
  if (headerRows.length) {
    const head = table.ownerDocument.createElement('tbody');
    for (const row of headerRows) head.appendChild(row.cloneNode(true));
    fragment.appendChild(head);
  }
  const body = table.ownerDocument.createElement('tbody');
  for (const row of bodyRows) body.appendChild(row);
  fragment.appendChild(body);
  return fragment;
}

/** 后续页壳：只克隆页眉页脚（去重 id 并标 aria-hidden），正文用空 article 壳。 */
function cloneContinuation(section: HTMLElement, articles: HTMLElement[]): PageShell {
  const shell = section.cloneNode(false) as HTMLElement;
  const header = directChild(section, 'HEADER');
  if (header) shell.appendChild(hideDuplicateIds(header.cloneNode(true) as HTMLElement));
  const clones = articles.map(article => article.cloneNode(false) as HTMLElement);
  for (const article of clones) shell.appendChild(article);
  const footer = directChild(section, 'FOOTER');
  if (footer) shell.appendChild(hideDuplicateIds(footer.cloneNode(true) as HTMLElement));
  return { section: shell, articles: clones };
}

function hideDuplicateIds(element: HTMLElement): HTMLElement {
  element.removeAttribute('id');
  for (const node of Array.from(element.querySelectorAll('[id]'))) node.removeAttribute('id');
  element.setAttribute('aria-hidden', 'true');
  return element;
}

function insertContinuations(section: HTMLElement, continuations: PageShell[]): void {
  const parent = section.parentNode;
  if (!parent) return;
  const cursor = section.nextSibling;
  for (const page of continuations) parent.insertBefore(page.section, cursor);
}

function fallbackPage(pageHost: HTMLElement): DocxPageRecord {
  const doc = pageHost.ownerDocument;
  const section = doc.createElement('section');
  section.className = 'docx';
  section.appendChild(doc.createElement('article'));
  section.setAttribute('data-page', '1');
  (pageHost.querySelector('.docx-wrapper') ?? pageHost).appendChild(section);
  return { page: 1, section, aspectRatio: A4_ASPECT, previewLines: [] };
}

function aspectRatioOf(section: HTMLElement): number {
  const rect = section.getBoundingClientRect();
  if (rect.width > 0 && rect.height > 0) return clamp(rect.width / rect.height, 0.05, 20);
  return A4_ASPECT;
}

/** 页首标题：跨页后每页自己的第一个标题，截断到 60 字符供右轨页签显示。 */
function labelOf(section: HTMLElement): string | undefined {
  for (const block of bodyBlocks(section)) {
    const heading = block.matches(HEADING_SELECTOR)
      ? block
      : block.querySelector<HTMLElement>(HEADING_SELECTOR);
    if (!heading) continue;
    const text = (heading.textContent ?? '').replace(/[\s\u00a0]+/g, ' ').trim();
    if (text) return text.slice(0, 60);
  }
  return undefined;
}

/** 首块行宽比：真实浏览器用 Range 取行盒宽度，取不到时退回块宽。 */
function previewLinesOf(section: HTMLElement): readonly number[] {
  const blocks = bodyBlocks(section).slice(0, MAX_PREVIEW_LINES);
  if (!blocks.length) return [];
  const computed = getComputedStyle(section);
  const rect = section.getBoundingClientRect();
  const contentWidth = rect.width - px(computed.paddingLeft) - px(computed.paddingRight);
  return blocks.map(block => {
    if (!(contentWidth > 0)) return 1;
    let lineWidth = 0;
    try {
      const range = block.ownerDocument.createRange();
      range.selectNodeContents(block);
      const rects = typeof range.getClientRects === 'function' ? range.getClientRects() : null;
      if (rects) {
        for (let index = 0; index < rects.length; index++) {
          const line = rects[index];
          if (line.width > lineWidth) lineWidth = line.width;
        }
      }
    } catch {
      lineWidth = 0;
    }
    if (!lineWidth) lineWidth = rectWidth(block);
    if (!lineWidth) return 1;
    return clamp(lineWidth / contentWidth, MIN_PREVIEW_RATIO, 1);
  });
}

function bodyBlocks(section: HTMLElement): HTMLElement[] {
  const blocks: HTMLElement[] = [];
  for (const article of Array.from(section.children)) {
    if (article.tagName !== 'ARTICLE') continue;
    for (const block of Array.from(article.children)) blocks.push(block as HTMLElement);
  }
  return blocks;
}

function tableRows(table: HTMLTableElement): HTMLElement[] {
  const rows: HTMLElement[] = [];
  // docx-preview 直接把 <tr> 挂在 <table> 下（不生成 tbody），因此按 table.rows 取全部行再排除表头 / 表尾。
  for (const row of Array.from(table.rows)) {
    const parent = row.parentElement?.tagName;
    if (parent === 'THEAD' || parent === 'TFOOT') continue;
    rows.push(row);
  }
  return rows;
}

function pageHeightOf(section: HTMLElement, computed: CSSStyleDeclaration): number {
  const inline = px(section.style.minHeight) || px(section.style.height);
  if (inline > 0) return inline;
  const computedMin = px(computed.minHeight);
  if (computedMin > 0) return computedMin;
  // 页面设置只来自节属性：docx-preview 把 w:sectPr 的纸张几何写成内联 min-height。
  // computed.height 在 height:auto 时是内容的 used height——文档缺 w:sectPr 时它就是整篇内容高，
  // 拿它当页高会让超页判断永远不成立（整篇只出一页）。缺节属性时按缺省 A4 纸高分页。
  return A4_PAGE_HEIGHT;
}

function columnCountOf(element: HTMLElement): number {
  const inline = element.style.getPropertyValue('column-count') || (element.style as CSSStyleDeclaration).columnCount;
  const computed = getComputedStyle(element);
  const value = computed.columnCount || computed.getPropertyValue('column-count') || inline || '';
  const count = Number.parseInt(value, 10);
  return Number.isFinite(count) ? count : 1;
}

function directChild(element: HTMLElement, tag: string): HTMLElement | null {
  for (const child of Array.from(element.children)) {
    if (child.tagName === tag) return child as HTMLElement;
  }
  return null;
}

function directChildHeight(element: HTMLElement, tag: string): number {
  const child = directChild(element, tag);
  return child ? rectHeight(child) : 0;
}

function rectHeight(element: HTMLElement): number {
  const rect = element.getBoundingClientRect();
  if (Number.isFinite(rect.height) && rect.height > 0) return rect.height;
  const offset = element.offsetHeight;
  return Number.isFinite(offset) && offset > 0 ? offset : 0;
}

/**
 * 块高按相邻块顶边步长量：同一 article 里下一块的顶边与本块的顶边之差已经包含
 * 块间距与折叠后的外边距，再加一次块自身的边框盒会把外边距重复计入。
 * 末块没有下一块作参照，用自身高度加上边距（底边距与节边折叠，不再加 marginBottom）。
 */
function strideHeight(node: HTMLElement, next: HTMLElement | undefined): number {
  const rect = node.getBoundingClientRect();
  const base = Number.isFinite(rect.height) && rect.height > 0 ? rect.height : rectHeight(node);
  if (next) {
    const nextRect = next.getBoundingClientRect();
    const stride = nextRect.top - rect.top;
    if (Number.isFinite(stride) && stride > base) return stride;
    return base;
  }
  const marginTop = px(getComputedStyle(node).marginTop);
  return base + marginTop;
}

function rectWidth(element: HTMLElement): number {
  const rect = element.getBoundingClientRect();
  if (Number.isFinite(rect.width) && rect.width > 0) return rect.width;
  const offset = element.offsetWidth;
  return Number.isFinite(offset) && offset > 0 ? offset : 0;
}

/** 长度 → px。docx-preview 把节高写成内联 `min-height: 841.9pt`：pt 必须按 96/72 换算，
 *  否则每页预算少 25%，正文只排到真实版心高度的约七成就被切页。 */
function px(value: string | undefined): number {
  if (!value) return 0;
  const text = value.trim();
  const parsed = Number.parseFloat(text);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return text.toLowerCase().endsWith('pt') ? (parsed * 96) / 72 : parsed;
}

