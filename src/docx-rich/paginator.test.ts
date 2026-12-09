// @vitest-environment jsdom
// 渲染后块级分页器：无显式分页符的自然切页、跨页大表续表头、多栏跳过、
// 超高块独占一页不死循环，以及分页后正文节点不丢不重。
import { describe, expect, it, vi } from 'vitest';
import { paginateDocxSections } from './paginator';

function box(el: Element, width: number, height: number, top = 0): void {
  const rect = {
    width,
    height,
    top,
    left: 0,
    right: width,
    bottom: top + height,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
  Object.defineProperty(el, 'getBoundingClientRect', { configurable: true, value: () => rect });
}

function fixture(): { host: HTMLElement; section: HTMLElement; article: HTMLElement } {
  const host = document.createElement('div');
  host.innerHTML = '<div class="docx-wrapper"><section class="docx"><article></article></section></div>';
  const section = host.querySelector('section.docx') as HTMLElement;
  box(section, 794, 1122.5);
  return { host, section, article: section.querySelector('article') as HTMLElement };
}

function paragraph(article: HTMLElement, text: string, height: number): HTMLElement {
  const p = document.createElement('p');
  p.textContent = text;
  box(p, 600, height);
  article.append(p);
  return p;
}

describe('Word 渲染后分页器', () => {
  it('节高内联样式以 pt 给出时（docx-preview 的写法）按 96/72 换算，分页与 px 写法一致', () => {
    const { host, section, article } = fixture();
    section.style.minHeight = '841.9pt'; // A4：841.9pt = 1122.5px
    Array.from({ length: 12 }, (_, index) => paragraph(article, `第 ${index + 1} 段`, 300));
    expect(paginateDocxSections(host).length).toBe(4);
  });

  it('没有分节属性时按缺省 A4 页高分页，不把内容高当页高', () => {
    const { host, section, article } = fixture();
    // 真实浏览器里 height:auto 算出来就是内容高：文档没有 w:sectPr 时正是旧逻辑当作页高的那个值。
    const realGet = window.getComputedStyle.bind(window);
    const computed = realGet(section);
    const fake = {
      paddingTop: computed.paddingTop,
      paddingBottom: computed.paddingBottom,
      paddingLeft: computed.paddingLeft,
      paddingRight: computed.paddingRight,
      minHeight: 'auto',
      height: '1800px',
      columnCount: 'auto',
      getPropertyValue: () => '',
    } as unknown as CSSStyleDeclaration;
    const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element: Element, pseudo?: string | null) =>
      (element === section ? fake : realGet(element, pseudo ?? undefined)));
    try {
      for (let index = 0; index < 6; index++) paragraph(article, `第 ${index + 1} 段`, 300);
      expect(paginateDocxSections(host)).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('模型里的表头行落到 DOM（data-docx-header），跨页续表每页都带表头', () => {
    const { host, article } = fixture();
    const table = document.createElement('table');
    const rows = Array.from({ length: 8 }, (_, index) => {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.textContent = `r${index}`;
      tr.append(td);
      box(tr, 600, 250);
      table.append(tr);
      return tr;
    });
    box(table, 600, 250 * rows.length);
    article.append(table);
    const model = {
      documentPart: { body: { type: 'document', children: [{ type: 'table', children: rows.map((_, index) => ({ type: 'row', isHeader: index === 0 })) }] } },
    };
    paginateDocxSections(host, model);
    const tables = Array.from(host.querySelectorAll('table'));
    expect(tables.length).toBeGreaterThan(1);
    for (const split of tables) expect(split.rows[0]?.getAttribute('data-docx-header')).toBe('1');
    expect(host.querySelectorAll('article td').length).toBeGreaterThanOrEqual(8);
  });

  it('无分页符长文档按块高自然分页，data-page 连续且正文节点不丢不重', () => {
    const { host, article } = fixture();
    const blocks = Array.from({ length: 12 }, (_, index) => paragraph(article, `第 ${index + 1} 段`, 300));

    const pages = paginateDocxSections(host);

    expect(pages.length).toBe(4);
    expect(pages.map(page => page.page)).toEqual([1, 2, 3, 4]);
    expect(Array.from(host.querySelectorAll('section.docx')).map(section => section.getAttribute('data-page')))
      .toEqual(['1', '2', '3', '4']);
    const rendered = Array.from(host.querySelectorAll('section.docx p'));
    expect(rendered).toHaveLength(12);
    expect(new Set(rendered)).toEqual(new Set(blocks));
    expect(rendered.map(p => p.textContent)).toEqual(blocks.map(p => p.textContent));
    for (const page of pages) {
      expect(page.section.classList.contains('docx')).toBe(true);
      expect(page.aspectRatio).toBeGreaterThan(0);
      expect(page.previewLines.length).toBeLessThanOrEqual(6);
      for (const ratio of page.previewLines) expect(ratio).toBeGreaterThanOrEqual(0.2);
      for (const ratio of page.previewLines) expect(ratio).toBeLessThanOrEqual(1);
    }
    expect(pages[0].label).toBeUndefined();
  });

  it('超页高表格按 tbody > tr 逐行拆分，每张续表都带 thead 与 colgroup', () => {
    const { host, article } = fixture();
    const table = document.createElement('table');
    table.innerHTML = '<colgroup><col></colgroup>'
      + '<thead><tr><th>编号</th><th>内容</th></tr></thead><tbody></tbody>';
    const body = table.querySelector('tbody') as HTMLElement;
    const rows = Array.from({ length: 10 }, (_, index) => {
      const row = document.createElement('tr');
      const cell = document.createElement('td');
      cell.textContent = `第 ${index + 1} 行`;
      row.append(cell);
      box(row, 600, 250);
      body.append(row);
      return row;
    });
    box(table, 700, 2000);
    article.append(table);

    const pages = paginateDocxSections(host);

    expect(pages.length).toBe(3);
    expect(pages.map(page => page.section.querySelectorAll('tbody > tr').length)).toEqual([4, 4, 2]);
    for (const page of pages) {
      expect(page.section.querySelector('thead')).not.toBeNull();
      expect(page.section.querySelector('colgroup')).not.toBeNull();
    }
    expect(host.querySelectorAll('tbody > tr')).toHaveLength(10);
    expect(new Set(host.querySelectorAll('tbody > tr'))).toEqual(new Set(rows));
  });

  it('多栏 article 不拆分，保持整节一页', () => {
    const { host, section, article } = fixture();
    article.style.columnCount = '2';
    for (let index = 0; index < 6; index++) paragraph(article, `栏内 ${index + 1}`, 400);

    const pages = paginateDocxSections(host);

    expect(pages).toHaveLength(1);
    expect(pages[0].section).toBe(section);
    expect(section.getAttribute('data-page')).toBe('1');
    expect(section.querySelectorAll('p')).toHaveLength(6);
  });

  it('单个超高块独占一页且不会死循环', () => {
    const { host, article } = fixture();
    const tall = paragraph(article, '超页高代码块', 3000);
    const next = paragraph(article, '后续段落', 200);

    const pages = paginateDocxSections(host);

    expect(pages).toHaveLength(2);
    expect(pages[0].section.querySelectorAll('p').length).toBe(1);
    expect(pages[0].section.querySelector('p')).toBe(tall);
    expect(pages[1].section.querySelector('p')).toBe(next);
  });

  it('空文档也至少保留一页', () => {
    const { host, section } = fixture();

    const pages = paginateDocxSections(host);

    expect(pages).toHaveLength(1);
    expect(pages[0].page).toBe(1);
    expect(pages[0].section).toBe(section);
    expect(section.getAttribute('data-page')).toBe('1');
    expect(pages[0].previewLines).toEqual([]);
    expect(pages[0].aspectRatio).toBeCloseTo(794 / 1122.5, 3);
  });

  it('没有任何 section 的容器也返回一页', () => {
    const host = document.createElement('div');

    const pages = paginateDocxSections(host);

    expect(pages).toHaveLength(1);
    expect(host.querySelector('section.docx')).not.toBeNull();
    expect(pages[0].section.getAttribute('data-page')).toBe('1');
  });
});
