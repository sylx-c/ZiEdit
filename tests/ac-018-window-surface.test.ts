// @vitest-environment jsdom
// 视口窗口接入阅读面后的集成回归（009 A 阶段）：真实内核 + 真实阅读面，版面用一套确定的假几何驱动
// （jsdom 没有排版；每个顶层块固定 40px 高 + 10px 间隙，滚动容器高 300px）。
// 钉住的是契约里的行为（contracts/responsive-surface.md §3–§7）：窗口有界、滚动跟随且视口顶的块始终真实、
// 跨窗口的跳转 / 查找 / 复制结果不变、位置锚可还原、开关与形态切换、离开窗口的块不接收迟到结果、小文档不受影响。
// 夹具见 tests/helpers/pm-window-harness.ts（与 ac-018-window-editing 共用）。
import { required } from './required';
import { describe, expect, it, vi } from 'vitest';
import { TextSelection } from 'prosemirror-state';
import type { Node as ProseMirrorNode } from 'prosemirror-model';
import { createMarkdownKernel, MarkdownSurface, type MarkdownContextHit } from '../src/markdown-view/pm/view';
import type { CodeToken } from '../src/markdown-view/code-tokens';
import { MORE_CLASS, SPACER_CLASS } from '../src/markdown-view/pm/window/placeholder';
import { __columnMeasureStatsForTest, __forgetColumnWidthsForTest, SAMPLE_MAX_ROWS, WINDOW_COLGROUP_ATTR } from '../src/markdown-view/pm/window/table-columns';
import { isWindowEditingEnabled, isWindowingEnabled, setWindowEditingEnabled, setWindowingEnabled } from '../src/markdown-view/pm/window/window-policy';
import { BLOCK_PX, GAP_PX, SLOT_PX, VIEWPORT_PX, SCROLLER_TOP, ROW_PX, heightOverrides, paragraphs, mounted, flush, open, childrenOf, isSpacer, spacerHeight, isPlaceholder, isOffWindow } from './helpers/pm-window-harness';

/** 重用例的超时上限：600 段 × 多轮重排本身要 3 秒上下，全量并行、机器忙时实测冲到 5.5 秒，会撞上 Vitest 默认的 5 秒；断言不变。 */
const HEAVY_TEST_TIMEOUT_MS = 20000;

describe('视口窗口接入阅读面', () => {
  it('大文档挂载：窗口里的真实块数有上限，其余是不建子结构的占位；小文档不窗口化', async () => {
    const { surface, view } = await open(paragraphs(400));
    const stats = surface.windowStats();
    expect(stats?.active).toBe(true);
    const children = childrenOf(view);
    expect(children).toHaveLength(400);
    const live = children.filter(element => !isOffWindow(element));
    expect(live).toHaveLength(required(stats).presented);
    // 文首只有下侧余量：一屏 300 + 1,500 的余量，按每块 50px 换算不到 40 块
    expect(live.length).toBeLessThan(40);
    expect(live.length).toBeGreaterThan(10);
    const offWindow = children.filter(isOffWindow);
    expect(offWindow).toHaveLength(required(stats).placeholders);
    expect(offWindow.filter(isPlaceholder).every(element => element.hidden && element.childElementCount === 0)).toBe(true);
    // 文首只有下方一个合并占位，它撑出了其余各块的高度：滚动条总高度与整篇呈现相同（末块没有下外边距，差一个间隙以内）
    const spacers = offWindow.filter(isSpacer);
    expect(spacers).toHaveLength(1);
    expect(Math.abs(spacerHeight(spacers[0]) - (400 - required(stats).presented) * SLOT_PX)).toBeLessThanOrEqual(GAP_PX);
    expect(live.every(element => element.matches('p, h2') && !element.hidden)).toBe(true);
    expect(Math.abs((view.dom.parentElement as HTMLElement).scrollHeight - 400 * SLOT_PX)).toBeLessThanOrEqual(GAP_PX);
    expect(surface.getContent()).toBe(paragraphs(400));

    const small = await open('短文档\n\n只有几段。\n\n');
    expect(small.surface.windowStats()).toBeNull();
    expect(childrenOf(small.view).some(isPlaceholder)).toBe(false);
  });

  it('滚动时窗口跟随：窗口始终有界，视口顶的块是真实的，滚到文末同样成立', async () => {
    const { surface, scroller, view, layout } = await open(paragraphs(400));
    for (const top of [5000, 12000, 3000, 19000, 1e6]) {
      scroller.scrollTop = top;
      await flush();
      const stats = required(surface.windowStats());
      const children = childrenOf(view);
      // 视口 300 + 上下各 1,500 的余量，按每块 50px 换算是 73 块上下；窗口外的块高度是估的（这里估 34.5px、实际 50px），
      // 估算偏小时第一轮换窗会多呈现一些，量准后收拢——上限仍与视口成正比，不随文档变大
      expect(stats.presented).toBeLessThan(140);
      expect(stats.presented).toBeGreaterThan(10);
      expect(stats.presented + stats.placeholders).toBe(400);
      const index = layout.topIndex(scroller);
      expect(isPlaceholder(children[index])).toBe(false);
      expect(children[index].getBoundingClientRect().top - SCROLLER_TOP).toBeLessThan(SLOT_PX);
      // 滚动条总高度与整篇呈现相同（差一个间隙以内）：窗口化不改变文档的总高度
      expect(Math.abs(scroller.scrollHeight - 400 * SLOT_PX)).toBeLessThanOrEqual(GAP_PX);
    }
    // 文末：最后一块在窗口里，前面是占位
    const children = childrenOf(view);
    expect(isPlaceholder(children[399])).toBe(false);
    expect(children.filter(isPlaceholder).length).toBeGreaterThan(320);
  });

  it('跳转：远处的大纲标题先换窗再定位，落点准确、目标真实呈现、窗口仍有界', async () => {
    const { surface, scroller, view } = await open(paragraphs(400));
    const headings = surface.headings();
    expect(headings.map(heading => heading.text)).toEqual(Array.from({ length: 40 }, (_, index) => `H${index * 10}`));
    expect(surface.scrollToHeading(headings.length - 2)).toBe(true);
    await flush();
    const heading = view.nodeDOM(headings[headings.length - 2].position) as HTMLElement;
    expect(isPlaceholder(heading)).toBe(false);
    expect(heading.textContent).toBe('H380');
    expect(heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top).toBeCloseTo(0, 6);
    expect(surface.currentHeadingIndex()).toBe(headings.length - 2);
    expect(required(surface.windowStats()).presented).toBeLessThan(75);
  });

  it('查找命中在窗口外：先换窗再设选区，命中所在的块真实呈现', async () => {
    const { surface, kernel, view } = await open(paragraphs(400));
    surface.openFindBar('Marker-351');
    surface.findStep(1);
    await vi.waitFor(() => expect(kernel.state.selection.empty).toBe(false));
    const selection = kernel.state.selection;
    expect(kernel.state.doc.textBetween(selection.from, selection.to)).toBe('Marker-351');
    const node = view.nodeDOM(selection.from);
    const block = node?.nodeType === 3 ? node.parentElement?.closest('.md-prose > *')
      : node instanceof Element ? node.closest('.md-prose > *') : undefined; // 非元素节点没有 closest：与原实现一致
    expect(block && isOffWindow(block)).toBe(false);
    expect(required(surface.windowStats()).presented).toBeLessThan(140);
  });

  it('位置锚按顶层块序号表达：离开时的行号（保留小数）还原后回到同一块、同一偏移', async () => {
    const { surface, scroller, layout } = await open(paragraphs(400));
    scroller.scrollTop = 9370;
    await flush();
    const before = layout.topIndex(scroller), offset = scroller.scrollTop - before * SLOT_PX, line = required(surface.sourceAnchorLine());
    expect(Number.isFinite(line)).toBe(true);
    scroller.scrollTop = 100;
    await flush();
    // 宿主存的是 sourceAnchorLine 的原值（宿主此前把它四舍五入成整数行——小数部分就是块内偏移，丢了它，
    // 标题滚到贴近视口顶时切回会被挪动一个标题上外边距；真机实测 33px）
    surface.scrollToSourceLine(Math.max(1, line));
    await flush();
    // 回到同一块、块内偏移不变。绝对滚动位置不必相同：窗口外的块高度是估的，还原时按当前的估算撑滚动条
    expect(layout.topIndex(scroller)).toBe(before);
    expect(scroller.scrollTop - layout.topIndex(scroller) * SLOT_PX).toBeCloseTo(offset, 3);
  });

  it('右键「复制选区」取自文档模型：跨窗口的选区不缺中间的段，与 Ctrl+C 同文', async () => {
    const { surface, kernel, view, host } = await open(paragraphs(400));
    const doc = kernel.state.doc;
    const at = (marker: string): number => {
      let found = -1;
      doc.descendants((node, pos) => {
        if (found < 0 && node.isText) { const index = node.text?.indexOf(marker) ?? -1; if (index >= 0) found = pos + index; }
        return found < 0;
      });
      return found;
    };
    const anchor = at('Marker-5'), head = at('Marker-299') + 'Marker-299'.length;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, anchor, head)));
    await flush(); // 选区两端所在的块留在窗口里；主区间之外、两端之间的块仍是占位
    const requested = vi.fn();
    surface.onContextMenu = requested;
    const children = childrenOf(view);
    expect(children.slice(40, 290).every(isPlaceholder)).toBe(true); // 中间隔着占位
    expect(isOffWindow(children[5]) || isOffWindow(children[299])).toBe(false); // 两端都在页面里
    expect(required(surface.windowStats()).presented).toBeLessThan(45);
    required(host.querySelector('.md-pm-scroll')).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(requested).toHaveBeenCalledTimes(1);
    // 右键落在已有的跨窗口选区里：选区保持，落点判别报告「有选区」
    const hit = requested.mock.calls[0][1] as MarkdownContextHit;
    expect(hit.hasSelection).toBe(true);
    expect(kernel.state.selection.from).toBe(anchor);
    expect(kernel.state.selection.to).toBe(head);
    // 菜单的「复制」经表面执行：文本取自文档模型，不缺窗口外的段
    const written: string[] = [];
    const original = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', { value: { write: vi.fn(async (items: Record<string, Blob>) => { written.push(await items['text/plain'].text()); }), writeText: vi.fn(async (text: string) => { written.push(text); }) }, configurable: true });
    try {
      await expect(surface.execContextAction('copy')).resolves.toBe(true);
    } finally {
      Object.defineProperty(navigator, 'clipboard', { value: original, configurable: true });
    }
    const text = written.join('');
    expect(text).toContain('Marker-151');
    expect(text.startsWith('Marker-5')).toBe(true);
    expect(text).toBe(doc.textBetween(anchor, head, '\n\n'));
    expect(text).toBe(view.serializeForClipboard(view.state.selection.content()).text);
  });

  it('「复制选区」只在选区跨过窗口外的内容时改取文档模型：窗口内的选区、窗口关闭时照旧取页面选区', async () => {
    const { surface, kernel, view } = await open(paragraphs(400));
    const doc = kernel.state.doc;
    const at = (marker: string): number => {
      let found = -1;
      doc.descendants((node, pos) => {
        if (found < 0 && node.isText) { const index = node.text?.indexOf(marker) ?? -1; if (index >= 0) found = pos + index; }
        return found < 0;
      });
      return found;
    };
    vi.spyOn(document, 'getSelection').mockReturnValue({ toString: () => 'PAGE\tSELECTION' } as unknown as Selection);
    // 窗口内的选区：页面选区的文本原样可用（块间空白是页面选区自己的口径），不改口径
    view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, at('Marker-1'), at('Marker-4'))));
    await flush();
    expect(surface.copySelectionText()).toBe('PAGE\tSELECTION');
    // 跨窗口的选区：中间的块不在页面里，页面选区会缺一段——取文档模型
    const from = at('Marker-5'), to = at('Marker-299') + 'Marker-299'.length;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, from, to)));
    await flush();
    expect(surface.copySelectionText()).toBe(doc.textBetween(from, to, '\n\n'));
    // 窗口关闭（整篇呈现）：没有不在页面里的内容，回到页面选区
    surface.setWindowEnabled(false);
    await flush();
    expect(surface.copySelectionText()).toBe('PAGE\tSELECTION');
    // 二级窗口：大表格里跨过窗口外的行的选区同样取文档模型
    const table = await open('| a | b |\n| --- | --- |\n' + Array.from({ length: 400 }, (_, index) => `| r${index} | v${index} |`).join('\n') + '\n');
    const rows = table.kernel.state.doc;
    let rowFrom = -1, rowTo = -1;
    rows.descendants((node, pos) => {
      if (node.isText && node.text === 'r10') rowFrom = pos;
      if (node.isText && node.text === 'v390') rowTo = pos + 4;
      return rowFrom < 0 || rowTo < 0;
    });
    expect(rowFrom).toBeGreaterThan(0);
    expect(rowTo).toBeGreaterThan(rowFrom);
    table.view.dispatch(table.view.state.tr.setSelection(TextSelection.create(rows, rowFrom, rowTo)));
    await flush();
    expect(required(table.surface.windowStats()).active).toBe(true);
    expect(table.surface.copySelectionText()).toContain('r200');
    expect(table.surface.copySelectionText()).toBe(rows.textBetween(rowFrom, rowTo, '\n\n'));
  });

  it('「复制选区」碰到大代码块离屏的分块：先把选区里的分块亮出来再取页面选区，跨分块的文本逐字不缺', async () => {
    // 600 行（超过小块上限）：按 200 行切成三块。jsdom 没有几何，分块保持离屏起步的状态——真机上视口外的分块同样离屏
    const codeText = Array.from({ length: 600 }, (_, index) => `const value${index} = ${index} * 2;`).join('\n');
    const { surface, scroller } = await open(`before\n\n\`\`\`js\n${codeText}\n\`\`\`\n\nafter\n`);
    const code = required(scroller.querySelector('.md-code-static code'));
    const chunks = [...code.children] as HTMLElement[];
    const offscreen = () => chunks.map(chunk => chunk.classList.contains('is-offscreen'));
    expect(chunks).toHaveLength(3);
    expect(offscreen()).toEqual([true, true, true]);
    // 选区没碰到代码块：页面选区原样给出，离屏的分块不动
    const range = document.createRange();
    const pageSelection = (text: string) => vi.spyOn(document, 'getSelection')
      .mockReturnValue({ rangeCount: 1, getRangeAt: () => range, toString: () => text } as unknown as Selection);
    range.selectNodeContents(required(scroller.querySelector('.md-prose > p:last-of-type')));
    pageSelection('PAGE\tSELECTION');
    expect(surface.copySelectionText()).toBe('PAGE\tSELECTION');
    expect(offscreen()).toEqual([true, true, true]);
    // 从第 0 块中间选到第 2 块开头：浏览器给这种选区的文本会跳过不排版的分块（Chromium 实证），复制前先把它们亮出来
    range.setStart(required(required(chunks[0]).firstChild), 7);
    range.setEnd(required(required(chunks[2]).firstChild), 11);
    const expected = codeText.slice(7, codeText.length - (chunks[2].textContent.length - 11));
    expect(expected.startsWith('alue0 = 0 * 2;')).toBe(true);
    expect(expected).toContain('const value200 = 200 * 2;\nconst value201'); // 第 1 块整块在内
    expect(expected.endsWith('const value399 = 399 * 2;\nconst value')).toBe(true); // 止于第 2 块开头 11 个字符
    pageSelection(range.toString());
    expect(surface.copySelectionText()).toBe(expected);
    expect(offscreen()).toEqual([false, false, false]);
    expect(chunks.every(chunk => chunk.childElementCount === 0 && chunk.style.height === '')).toBe(true); // 亮出的是纯文本
  });

  it('大表格的二级窗口：行占位的高度恰好等于被替掉的行之和（不扣外边距）；列宽按整表一次排版锁定后写进窗口里的真实行', async () => {
    const rows = Array.from({ length: 600 }, (_, index) => `| r${index} | ${'v'.repeat(index % 9 + 1)}${index} |`);
    const { surface, scroller, view } = await open('# T\n\n| a | b |\n| --- | --- |\n' + rows.join('\n') + '\n\nafter\n');
    const tableEl = required(childrenOf(view)[1]) as HTMLTableElement;
    expect(tableEl.tagName).toBe('TABLE');
    await flush();
    const window_ = (surface as unknown as { window: { subs: Map<number, { parent: number; table: { prefix(index: number): number }; columns: number[]; topSpacer: HTMLElement | null; bottomSpacer: HTMLElement | null }>; ranges: readonly { parent: number; first: number; last: number }[] } }).window;
    // 滚到表的中部：表格块远高于窗口预算，行由二级窗口呈现
    scroller.scrollTop = 300 * ROW_PX; await flush(); scroller.scrollTop = 301 * ROW_PX; await flush();
    const sub = [...window_.subs.values()][0];
    expect(sub).toBeDefined();
    const range = required(window_.ranges.find(item => item.parent === sub.parent));
    const tableNow = childrenOf(view)[1] as HTMLTableElement;
    const liveRows = [...tableNow.rows].filter(row => !row.hidden && !row.classList.contains(SPACER_CLASS));
    expect(liveRows.length).toBeGreaterThan(5);
    expect(liveRows.length).toBeLessThan(200);
    // 视口顶落在第 299 行（表顶在 50px 处，每行 30px）：这一行真实呈现
    const rowAtViewport = liveRows.find(row => row.getBoundingClientRect().top <= SCROLLER_TOP + 1 && row.getBoundingClientRect().bottom > SCROLLER_TOP + 1);
    expect(rowAtViewport?.textContent).toMatch(/^r29[89]|^r30[01]/);
    // 上端占位行：写下的高度 = 首行之前的所有行之和（行间没有外边距可扣）
    expect(sub.topSpacer).not.toBeNull();
    const spacer = sub.topSpacer as HTMLElement;
    const written = (parseFloat(spacer.style.height) || 0) + (parseFloat(spacer.style.paddingTop) || 0);
    expect(Math.abs(written - sub.table.prefix(range.first))).toBeLessThan(0.001);
    // 列宽：有界样本表（≤ 128 行）按各列极值样本测量（夹具里单元格宽 = 文字长度 × 5 + 20：列 0 最长「r599」=40，列 1 最长「vvvvvvvvv593」=80），
    // 通过 <colgroup><col> + table-layout: fixed 锁定列宽，不再逐行逐单元格写内联 width
    expect(sub.columns).toEqual([4 * 5 + 20, 12 * 5 + 20]);
    expect(tableNow.style.tableLayout).toBe('fixed');
    const colgroup = tableNow.querySelector(`colgroup[${WINDOW_COLGROUP_ATTR}="1"]`);
    expect(colgroup).not.toBeNull();
    expect([...(colgroup?.querySelectorAll('col') ?? [])].map(col => (col as HTMLElement).style.width)).toEqual(['40px', '80px']);
    for (const row of liveRows) expect([...row.cells].every(cell => !(cell as HTMLElement).style.width)).toBe(true);
    // 窗口关闭、回到整篇呈现：撤掉 <colgroup> 与固定列宽，交回自动布局
    (surface as unknown as { setWindowEnabled(enabled: boolean): void }).setWindowEnabled(false);
    await flush();
    expect(required(surface.windowStats()).active).toBe(false);
    const full = childrenOf(view)[1] as HTMLTableElement;
    expect(full.querySelector(`colgroup[${WINDOW_COLGROUP_ATTR}="1"]`)).toBeNull();
    expect(full.style.tableLayout).toBe('');
    expect([...full.rows].every(row => [...row.cells].every(cell => !(cell as HTMLElement).style.width))).toBe(true);
  }, 60_000); // 600 行大表格：Windows CI 慢机器实测 6.3 s，超过 5 s 缺省上限；断言是高度精确相等，不是计时判据

  it('大表格有界抽样列宽锁定：隐藏测量 DOM 行数恒 ≤ 128，捕获远端极值并通过 <colgroup> 锁定列宽且滚动期间不跳动', async () => {
    __forgetColumnWidthsForTest();
    // 800 条数据行 + 1 行表头 = 801 行（远超 128 样本上限，避免 jsdom 假版面 O(N²) previousElementSibling 拖慢单测；
    // 6,501 行全量 ProseMirror 树抽样与 DOM 测量行数上限在 block-window.test.ts 同步实测）。
    // 第 720 行放置超长极值单元格，验证抽样捕获远端极值且测量表行数恒 ≤ 128。
    const rows = Array.from({ length: 800 }, (_, index) =>
      index === 720
        ? `| ultra-long-key-${index} | ${'宽'.repeat(18)} |`
        : `| k${index} | v${index % 97} |`,
    );
    const { surface, scroller, view } = await open('# BigTable\n\n| key | val |\n| --- | --- |\n' + rows.join('\n') + '\n');
    await flush();
    const tableNow = required(childrenOf(view)[1]) as HTMLTableElement;
    const stats = __columnMeasureStatsForTest();
    expect(stats.measurements).toBe(1);
    expect(stats.lastSampleRows).toBeGreaterThan(0);
    expect(stats.lastSampleRows).toBeLessThanOrEqual(SAMPLE_MAX_ROWS);
    expect(tableNow.style.tableLayout).toBe('fixed');
    const colWidths = () => [...tableNow.querySelectorAll(`colgroup[${WINDOW_COLGROUP_ATTR}="1"] col`)].map(col => (col as HTMLElement).style.width);
    const initialWidths = colWidths();
    // 第 720 行的极值单元格已被抽样捕获（列 0：'ultra-long-key-720' 18 字符 → 110px；列 1：18 汉字 → 110px）
    expect(initialWidths).toEqual([`${'ultra-long-key-720'.length * 5 + 20}px`, `${18 * 5 + 20}px`]);
    // 在大表格内跨数百行滚动：列宽稳定不跳动，也不重复触发列宽测量
    for (const row of [120, 360, 620]) {
      scroller.scrollTop = row * ROW_PX;
      await flush();
      expect(colWidths()).toEqual(initialWidths);
    }
    expect(__columnMeasureStatsForTest().measurements).toBe(1);
    expect(required(surface.windowStats()).active).toBe(true);
  }, HEAVY_TEST_TIMEOUT_MS);

  it('Ctrl+End 贴底：从文档中部跳到文末落在最底；此后块高变化时仍贴着文末，用户滚动之后恢复「眼前内容不动」', async () => {
    // jsdom 没有尺寸观察器：装一个假的，拿到回调，用来模拟「图片加载、公式出图之后块变高」
    let resized: ((entries: Array<{ target: Element; borderBoxSize: Array<{ blockSize: number }>; contentRect: { height: number } }>) => void) | undefined;
    const globals = globalThis as { ResizeObserver?: unknown };
    const realObserver = globals.ResizeObserver;
    globals.ResizeObserver = class { constructor(callback: NonNullable<typeof resized>) { resized = callback; } observe() {} unobserve() {} disconnect() {} };
    try {
      const { surface, scroller, view, host, layout } = await open(paragraphs(400));
      const gap = (): number => scroller.scrollHeight - VIEWPORT_PX - scroller.scrollTop;
      const key = (name: string): void => {
        const event = new KeyboardEvent('keydown', { key: name, ctrlKey: true, bubbles: true, cancelable: true });
        required(host.querySelector('.md-pm-scroll')).dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
      };
      scroller.scrollTop = 10000;
      await flush();
      key('End');
      await flush();
      expect(gap()).toBe(0); // 贴到文档底边，差出估算误差也不行
      expect(isOffWindow(required(childrenOf(view)[399]))).toBe(false);
      expect(required(surface.windowStats()).presented).toBeLessThan(140);
      const grow = (element: Element, height: number): void => {
        heightOverrides.set(element, height);
        required(resized)([{ target: element, borderBoxSize: [{ blockSize: height }], contentRect: { height } }]);
      };
      // 视口里最后一块变高：视口底边仍贴着文档底边（不贴底的话新长出来的 40px 落到视口下面）
      const last = required(childrenOf(view)[399]);
      grow(last, 80);
      await flush();
      expect(gap()).toBe(0);
      // 假版面末块后面也留着 10px 间隙：块底边在视口底边之上一个间隙处
      expect(required(childrenOf(view)[399]).getBoundingClientRect().bottom).toBe(SCROLLER_TOP + VIEWPORT_PX - GAP_PX);
      // 用户往上滚：贴底结束，之后的高度变化照旧保持眼前内容不动（上方的块变高，滚动位置跟着补）
      scroller.scrollTop -= 100;
      await flush();
      const children = childrenOf(view);
      const keptVisible = children[395], keptTop = keptVisible.getBoundingClientRect().top, aboveEnd = children[390];
      expect(isOffWindow(keptVisible) || isOffWindow(aboveEnd)).toBe(false);
      expect(aboveEnd.getBoundingClientRect().bottom).toBeLessThanOrEqual(SCROLLER_TOP);
      const before = scroller.scrollTop;
      grow(aboveEnd, 100);
      await flush();
      expect(scroller.scrollTop).toBe(before + 60);
      expect(keptVisible.getBoundingClientRect().top).toBe(keptTop);
      // 别的跳转（大纲）之后也不再贴底
      scroller.scrollTop = 100;
      await flush();
      const settled = childrenOf(view);
      const visible = settled[layout.topIndex(scroller)], visibleTop = visible.getBoundingClientRect().top;
      const above = settled.find(element => !isOffWindow(element) && element.getBoundingClientRect().bottom <= SCROLLER_TOP);
      expect(above).toBeDefined();
      grow(required(above), 120);
      await flush();
      expect(visible.getBoundingClientRect().top).toBe(visibleTop);
      key('Home');
      expect(scroller.scrollTop).toBe(0);
      key('End');
      await flush();
      expect(gap()).toBe(0);
    } finally {
      if (realObserver === undefined) delete globals.ResizeObserver; else globals.ResizeObserver = realObserver;
    }
  });

  it('选区钉住的块紧挨主区间时不会被当成合并占位：占位只落在窗口外的块上，真实块的位置与高度不变，滚动不出现空白', async () => {
    const { surface, kernel, scroller, view, layout } = await open(paragraphs(400));
    const doc = kernel.state.doc;
    const at = (marker: string): number => {
      let found = -1;
      doc.descendants((node, pos) => {
        if (found < 0 && node.isText) { const index = node.text?.indexOf(marker) ?? -1; if (index >= 0) found = pos + index; }
        return found < 0;
      });
      return found;
    };
    // 先把全文滚一遍让每块都量过：窗口外的高度起初是估算，只有量过之后位置才与整篇呈现逐像素相同
    for (let top = 0; top <= 400 * SLOT_PX; top += 250) { scroller.scrollTop = top; await flush(); }
    scroller.scrollTop = 0;
    await flush();
    required(kernel.view).dispatch(required(kernel.view).state.tr.setSelection(TextSelection.create(doc, at('Marker-5'), at('Marker-299'))));
    await flush();
    // 让主区间恰好从钉住的第 299 块之后开始：按主区间实际的起点微调滚动位置（窗口外的块高度起初是估算的，一次未必到位）
    // 白盒读取窗口控制器的区间（私有字段；本文件其它用例同样经 as unknown as 读取 surface.window）
    const window_ = (surface as unknown as { window: { windowRanges: readonly { parent: number; first: number; last: number }[] } }).window;
    for (let attempt = 0; attempt < 12 && window_.windowRanges[0].first !== 300; attempt++) {
      scroller.scrollTop += (300 - window_.windowRanges[0].first) * SLOT_PX;
      await flush();
    }
    const children = childrenOf(view);
    const stats = required(surface.windowStats());
    expect(stats.active).toBe(true);
    expect(window_.windowRanges.map(range => `${range.first}..${range.last}`).join(' ')).toMatch(/(^| )300\.\.\d+/);
    // 钉住的块还是真实块：没有占位类名、高度照旧
    expect(children[299].classList.contains(SPACER_CLASS)).toBe(false);
    expect(isPlaceholder(children[299])).toBe(false);
    expect(children[299].getBoundingClientRect().height).toBe(BLOCK_PX);
    // 占位只有三个：文首到钉住的第 5 块之间、第 5 块到第 299 块之间、主区间之后
    const spacers = children.flatMap((element, index) => element.classList.contains(SPACER_CLASS) ? [index] : []);
    expect(spacers).toEqual([4, 298, expect.any(Number)]);
    expect(spacers[2]).toBeGreaterThan(299);
    // 真实块落在整篇呈现时的位置上
    const offset = (element: Element): number => element.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    expect(Math.round(offset(children[5]))).toBe(5 * SLOT_PX);
    expect(Math.round(offset(children[299]))).toBe(299 * SLOT_PX);
    expect(Math.round(offset(children[300]))).toBe(300 * SLOT_PX);
    // 接着往上滚：视口顶的块始终是真实的，没有任何一块的高度被记成占位的高度
    const heights = () => {
      const window_ = (surface as unknown as { window: { blockHeight(index: number): number } }).window;
      return Array.from({ length: 400 }, (_, index) => window_.blockHeight(index));
    };
    for (const _ of [0, 1, 2, 3]) {
      scroller.scrollTop -= 160;
      await flush();
      const current = childrenOf(view);
      expect(isPlaceholder(current[layout.topIndex(scroller)])).toBe(false);
      expect(required(surface.windowStats()).presented).toBeLessThan(140);
    }
    expect(Math.max(...heights())).toBeLessThanOrEqual(BLOCK_PX);
  }, HEAVY_TEST_TIMEOUT_MS);

  it('窗口首块落在整篇呈现时的位置：合并占位的高度精确到引擎的最小单位（标题的上外边距不在栅格上、引擎向下取整也不差一个单位）', async () => {
    const { surface, scroller, view, layout } = await open(paragraphs(400), 'md', undefined, { engineUnit: 1 / 64, headingMarginTop: 10.31 });
    const window_ = (surface as unknown as { window: { windowRanges: readonly { parent: number; first: number; last: number }[] } }).window;
    const offset = (element: Element): number => element.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    // 先把全文滚一遍让每块都量过
    for (let top = 0; top <= 400 * SLOT_PX; top += 250) { scroller.scrollTop = top; await flush(); }
    const samples: Array<{ index: number; windowed: number }> = [];
    const sample = async (): Promise<void> => {
      const children = childrenOf(view);
      const first = required(window_.windowRanges.find(range => range.parent === -1)).first;
      expect(isOffWindow(children[first])).toBe(false);
      samples.push({ index: first, windowed: offset(children[first]) }, { index: layout.topIndex(scroller), windowed: offset(children[layout.topIndex(scroller)]) });
    };
    for (const top of [3000, 9370, 15000, 250, 12000, 6000]) { scroller.scrollTop = top; await flush(); await sample(); }
    // 让一个标题恰好是窗口首块：只有它紧跟着上方的合并占位，它的上外边距才是那个不在栅格上的值
    scroller.scrollTop = 2000;
    await flush();
    for (let attempt = 0; attempt < 12 && required(window_.windowRanges.find(range => range.parent === -1)).first !== 40; attempt++) {
      scroller.scrollTop += (40 - required(window_.windowRanges.find(range => range.parent === -1)).first) * SLOT_PX;
      await flush();
    }
    expect(required(window_.windowRanges.find(range => range.parent === -1)).first).toBe(40);
    expect(required(childrenOf(view)[40]).tagName).toBe('H2');
    await sample();
    // 同一批块在整篇呈现时的位置：逐个与窗口化时相等（差一个单位就会让离半像素近的文字行挪动 1 个设备像素）
    surface.setWindowEnabled(false);
    await flush();
    for (const item of samples) expect(Math.abs(offset(required(childrenOf(view)[item.index])) - item.windowed)).toBeLessThan(1e-9);
  }, HEAVY_TEST_TIMEOUT_MS);

  it('尺寸观察器报来的大小不进布局表：它被引擎按 CSS 像素的 1/64 向下取整过，比真实高度矮不到 1/64px，写进去几百块就累计出零点几像素', async () => {
    // jsdom 没有尺寸观察器：装一个假的，拿到回调
    let resized: ((entries: Array<{ target: Element; borderBoxSize: Array<{ blockSize: number }>; contentRect: { height: number } }>) => void) | undefined;
    const globals = globalThis as { ResizeObserver?: unknown };
    const realObserver = globals.ResizeObserver;
    globals.ResizeObserver = class { constructor(callback: NonNullable<typeof resized>) { resized = callback; } observe() {} unobserve() {} disconnect() {} };
    try {
      const { surface, scroller, view } = await open(paragraphs(400));
      const window_ = (surface as unknown as { window: { blockHeight(index: number): number } }).window;
      scroller.scrollTop = 10000;
      await flush();
      const live = childrenOf(view).map((element, index) => ({ element, index })).filter(item => !isOffWindow(item.element));
      expect(live.length).toBeGreaterThan(40);
      const before = live.map(item => window_.blockHeight(item.index));
      // 首次观察的通知：大小与量到的相同，只是被取整过（每块矮 0.003125px）
      required(resized)(live.map(item => ({ target: item.element, borderBoxSize: [{ blockSize: BLOCK_PX - 0.003125 }], contentRect: { height: BLOCK_PX - 0.003125 } })));
      await flush();
      expect(live.map(item => window_.blockHeight(item.index))).toEqual(before);
      expect(Math.max(...before)).toBe(BLOCK_PX);
      // 块真的变了高：通知只当信号，数值自己量
      const grown = live[live.length - 1];
      heightOverrides.set(grown.element, 60);
      required(resized)([{ target: grown.element, borderBoxSize: [{ blockSize: 59.996875 }], contentRect: { height: 59.996875 } }]);
      await flush();
      expect(window_.blockHeight(grown.index)).toBe(60);
    } finally {
      if (realObserver === undefined) delete globals.ResizeObserver; else globals.ResizeObserver = realObserver;
    }
  });

  it('窗口里的块变高：顶边在视口顶之上的（整块在上面，或跨着视口顶），其下的内容不动；顶边在视口里的，下面的内容照常跟着挪', async () => {
    let resized: ((entries: Array<{ target: Element; borderBoxSize: Array<{ blockSize: number }>; contentRect: { height: number } }>) => void) | undefined;
    const globals = globalThis as { ResizeObserver?: unknown };
    const realObserver = globals.ResizeObserver;
    globals.ResizeObserver = class { constructor(callback: NonNullable<typeof resized>) { resized = callback; } observe() {} unobserve() {} disconnect() {} };
    try {
      const { surface, scroller, view } = await open(paragraphs(400));
      const window_ = (surface as unknown as { window: { blockHeight(index: number): number } }).window;
      const live = (): HTMLElement[] => childrenOf(view).filter(element => !isOffWindow(element));
      const topOf = (element: Element): number => element.getBoundingClientRect().top - SCROLLER_TOP;
      const grow = (element: Element, height: number): void => {
        heightOverrides.set(element, height);
        required(resized)([{ target: element, borderBoxSize: [{ blockSize: height }], contentRect: { height } }]);
      };
      // 先滚到文档中段，再让某个真实块的顶边停在 wanted（相对视口顶）处：按实际位置微调，直到命中。
      scroller.scrollTop = 10000;
      await flush();
      const place = async (wanted: number): Promise<HTMLElement> => {
        for (let attempt = 0; attempt < 40; attempt++) {
          await flush();
          const current = live();
          const block = current.find(element => Math.abs(topOf(element) - wanted) < 0.6);
          if (block) return block;
          const nearest = current.reduce((best, element) => Math.abs(topOf(element) - wanted) < Math.abs(topOf(best) - wanted) ? element : best, current[0]);
          scroller.scrollTop += topOf(nearest) - wanted;
        }
        throw new Error('could not place a live block at the wanted offset');
      };
      // 跨着视口顶的块（顶边在视口顶之上 20px，下半截在视口里）变高 40px：下面的内容不动
      const straddling = await place(-20);
      const below = straddling.nextElementSibling as HTMLElement;
      expect(isOffWindow(below)).toBe(false);
      const before = scroller.scrollTop, belowTop = topOf(below);
      grow(straddling, 80);
      await flush();
      expect(scroller.scrollTop).toBe(before + 40);
      expect(topOf(below)).toBeCloseTo(belowTop, 6);
      expect(window_.blockHeight(childrenOf(view).indexOf(straddling))).toBe(80);
      // 整块在视口上面的块变矮：同样补偿（向下滚时回到它，位置照旧）
      const above = straddling.previousElementSibling as HTMLElement;
      expect(isOffWindow(above)).toBe(false);
      expect(topOf(above) + 40).toBeLessThanOrEqual(0);
      const before2 = scroller.scrollTop, straddlingTop2 = topOf(straddling);
      grow(above, 20);
      await flush();
      expect(scroller.scrollTop).toBe(before2 - 20);
      expect(topOf(straddling)).toBeCloseTo(straddlingTop2, 6);
      // 顶边在视口里的块变高：不补偿，下面的内容跟着下移——那是版面本身在变
      const inside = await place(120);
      const before3 = scroller.scrollTop;
      grow(inside, 90);
      await flush();
      expect(scroller.scrollTop).toBe(before3);
      expect(topOf(inside.nextElementSibling as HTMLElement)).toBeCloseTo(120 + 90 + GAP_PX, 6);
    } finally {
      if (realObserver === undefined) delete globals.ResizeObserver; else globals.ResizeObserver = realObserver;
    }
  });

  /** 批量高度变化用例的公共夹具：假 ResizeObserver、整批改高度后一次性通知、把某个真实块的顶边停到指定位置。 */
  async function withBatchResize(body: (tools: {
    scroller: HTMLElement; topOf: (element: Element) => number; place: (wanted: number) => Promise<HTMLElement>;
    batch: (changes: Array<{ element: Element; height: number }>) => void;
  }) => Promise<void>): Promise<void> {
    let resized: ((entries: Array<{ target: Element; borderBoxSize: Array<{ blockSize: number }>; contentRect: { height: number } }>) => void) | undefined;
    const globals = globalThis as { ResizeObserver?: unknown };
    const realObserver = globals.ResizeObserver;
    globals.ResizeObserver = class { constructor(callback: NonNullable<typeof resized>) { resized = callback; } observe() {} unobserve() {} disconnect() {} };
    try {
      const { scroller, view } = await open(paragraphs(400));
      const topOf = (element: Element): number => element.getBoundingClientRect().top - SCROLLER_TOP;
      const live = (): HTMLElement[] => childrenOf(view).filter(element => !isOffWindow(element));
      scroller.scrollTop = 10000;
      await flush();
      const place = async (wanted: number): Promise<HTMLElement> => {
        for (let attempt = 0; attempt < 40; attempt++) {
          await flush();
          const current = live();
          const block = current.find(element => Math.abs(topOf(element) - wanted) < 0.6);
          if (block) return block;
          const nearest = current.reduce((best, element) => Math.abs(topOf(element) - wanted) < Math.abs(topOf(best) - wanted) ? element : best, current[0]);
          scroller.scrollTop += topOf(nearest) - wanted;
        }
        throw new Error('could not place a live block at the wanted offset');
      };
      await body({ scroller, topOf, place, batch: changes => {
        for (const change of changes) heightOverrides.set(change.element, change.height);
        required(resized)(changes.map(change => ({ target: change.element, borderBoxSize: [{ blockSize: change.height }], contentRect: { height: change.height } })));
      } });
    } finally {
      if (realObserver === undefined) delete globals.ResizeObserver; else globals.ResizeObserver = realObserver;
    }
  }

  it('同一批通知：视口顶上方的块变矮把视口里的块拉到视口顶之上——视口里的块按变化前的位置判定，它自己的变化不补偿', async () => {
    await withBatchResize(async ({ scroller, topOf, place, batch }) => {
      // inside：顶边在视口顶之下 10px（视口里的第一块）；above：紧挨其上、整块在视口顶之上（顶边 −40，底边 0）
      const inside = await place(10);
      const above = inside.previousElementSibling as HTMLElement;
      expect(isOffWindow(above)).toBe(false);
      expect(topOf(above)).toBeCloseTo(-BLOCK_PX, 6);
      const before = scroller.scrollTop;
      // 公式出图后源码块缩成一行：同一批里 above 40→5、inside 40→12。above 缩了 35，inside 的顶边被拉到 −25——
      // 按通知到达时的位置判，inside 会被当成「视口顶之上的块」而多补它自己的 28：读者眼前的那一块向下跳 28px
      batch([{ element: above, height: 5 }, { element: inside, height: 12 }]);
      await flush();
      expect(topOf(above)).toBeCloseTo(-5, 6); // 变矮后底边仍贴着视口顶：顶边从 −40 移到 −5
      expect(topOf(inside)).toBeCloseTo(10, 6); // 视口里的那一块：顶边照旧在视口顶之下 10px（修前 +38）
      expect(scroller.scrollTop).toBeCloseTo(before - (BLOCK_PX - 5), 6);
    });
    // 条目顺序无关：同一批倒着报，补偿相同
    await withBatchResize(async ({ scroller, topOf, place, batch }) => {
      const inside = await place(10);
      const above = inside.previousElementSibling as HTMLElement;
      const before = scroller.scrollTop;
      batch([{ element: inside, height: 12 }, { element: above, height: 5 }]);
      await flush();
      expect(topOf(inside)).toBeCloseTo(10, 6);
      expect(scroller.scrollTop).toBeCloseTo(before - (BLOCK_PX - 5), 6);
    });
  });

  it('同一批通知：更上方的块变高把视口顶之上的块推到视口顶之下——被推下去的块按变化前的位置判定，照常补偿', async () => {
    await withBatchResize(async ({ scroller, topOf, place, batch }) => {
      const inside = await place(10);
      const above = inside.previousElementSibling as HTMLElement; // 顶边 −40：整块在视口顶之上
      const higher = above.previousElementSibling as HTMLElement; // 顶边 −90
      expect(isOffWindow(higher)).toBe(false);
      const before = scroller.scrollTop;
      // 同一批里 higher 40→100（高 60）、above 40→20（矮 20）：above 被推到 +20，按通知到达时的位置判会被当成
      // 「视口里的块」而不补它自己的 −20：读者眼前的内容上跳 20px
      batch([{ element: higher, height: 100 }, { element: above, height: 20 }]);
      await flush();
      expect(topOf(inside)).toBeCloseTo(10, 6); // 视口里的那一块不动（修前 −10）
      expect(topOf(above)).toBeCloseTo(-20, 6); // 变矮后的 above 底边照旧贴着视口顶上方的间隙
      expect(scroller.scrollTop).toBeCloseTo(before + 40, 6);
    });
  });

  it('换窗带迟滞：视口离窗口边缘还有迟滞余量时不换窗；用到只剩迟滞余量才换，换出来的窗口仍带完整余量', async () => {
    const { surface, scroller, view } = await open(paragraphs(400));
    const window_ = (surface as unknown as { window: { windowGeneration: number; windowRanges: readonly { parent: number; first: number; last: number }[] } }).window;
    const main = () => required(window_.windowRanges.find(range => range.parent === -1));
    // 文首起步：窗口按完整余量盖住视口（300px）加上下余量
    expect(main().first).toBe(0);
    const initialBottom = main().last * SLOT_PX, generation = window_.windowGeneration;
    // 滚 200px（约 4 块）：余量还很多，不换窗
    scroller.scrollTop = 200;
    await flush();
    expect(window_.windowGeneration).toBe(generation);
    expect(main().last * SLOT_PX).toBe(initialBottom);
    // 视口顶的块始终是真实呈现的
    expect(isOffWindow(childrenOf(view)[Math.floor(200 / SLOT_PX)])).toBe(false);
    // 滚到视口底 + 迟滞余量刚越过窗口下缘：换窗，新窗口的下缘在视口底之下还有完整余量
    const scrolled = initialBottom - VIEWPORT_PX - 600 + 2 * SLOT_PX;
    scroller.scrollTop = scrolled;
    await flush();
    expect(window_.windowGeneration).toBeGreaterThan(generation);
    const after = main();
    expect(after.first).toBeLessThan(Math.floor(scrolled / SLOT_PX));
    // 新窗口的下缘：视口底之下至少 1,400px（完整余量 1,500，容许估算与实测的零头）
    expect(after.last * SLOT_PX).toBeGreaterThanOrEqual(scrolled + VIEWPORT_PX + 1400);
    // 一小步一小步地滚：不是每滚过一块的边界都换窗
    let swaps = 0, previous = window_.windowGeneration;
    for (let step = 0; step < 10; step++) { scroller.scrollTop += 50; await flush(); if (window_.windowGeneration !== previous) { swaps++; previous = window_.windowGeneration; } }
    expect(swaps).toBeLessThanOrEqual(2);
  });

  it('异步内容没到位的块离开窗口时：同一内容量到过到位高度就用它，否则保留加载态高度（不进高度记忆）；到位后的高度才记入高度记忆', async () => {
    let resized: ((entries: Array<{ target: Element }>) => void) | undefined;
    const globals = globalThis as { ResizeObserver?: unknown };
    const realObserver = globals.ResizeObserver;
    globals.ResizeObserver = class { constructor(callback: NonNullable<typeof resized>) { resized = callback; } observe() {} unobserve() {} disconnect() {} };
    try {
      // 两段内容完全相同的图片段落（内容指纹相同 → 共享同一份高度记忆）
      const source = paragraphs(400)
        .replace('Marker-251 paragraph text.', 'Same image paragraph ![图片](missing-251.png)')
        .replace('Marker-252 paragraph text.', 'Same image paragraph ![图片](missing-251.png)');
      const { surface, scroller, view } = await open(source);
      const window_ = (surface as unknown as { window: { blockHeight(index: number): number; windowRanges: readonly { parent: number; first: number; last: number }[] } }).window;
      const height = (index: number): number => window_.blockHeight(index);
      const block = (): HTMLElement => required(childrenOf(view)[251]);
      const visit = async (index: number): Promise<void> => { scroller.scrollTop = index * SLOT_PX - 200; await flush(); };
      await visit(251);
      expect(isOffWindow(block())).toBe(false);
      expect(block().querySelector('.md-image-status')?.textContent).not.toBe(''); // 图片还在加载
      // 加载态的块量到 80：进布局表（它在页面里，位置要准），不进高度记忆
      heightOverrides.set(block(), 80);
      required(resized)([{ target: block() }]);
      await flush();
      expect(height(251)).toBe(80);
      // 滚远：这一块要离开窗口，但图片还没到位——先留在页面里等出图（单块钉住）
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      scroller.scrollTop = 9000; await flush();
      expect(isOffWindow(block())).toBe(false);
      expect(window_.windowRanges.some(range => range.first === 251 && range.last === 252)).toBe(true);
      // 到期还没到位：放走；这一内容没有到位高度可查，保留量到的加载态高度（图片出图失败后的高度与加载态相同）
      await vi.advanceTimersByTimeAsync(1700); await flush();
      expect(isOffWindow(block())).toBe(true);
      expect(height(251)).toBe(80);
      vi.useRealTimers();
      // 同一内容的另一块（252）内容到位（图片出图，高 70）：真实高度记入高度记忆
      await visit(252);
      const twin = (): HTMLElement => required(childrenOf(view)[252]);
      expect(isOffWindow(twin())).toBe(false);
      Object.defineProperty(twin().querySelector('img'), 'complete', { configurable: true, get: () => true });
      required(twin().querySelector('.md-image-status')).textContent = '';
      heightOverrides.set(twin(), 70);
      required(resized)([{ target: twin() }]);
      await flush();
      expect(height(252)).toBe(70);
      // 251 还在加载态时再离开窗口、到期：按高度记忆里同一内容的到位高度 70 记账（重新呈现后是新的元素，加载态高度仍是 80）
      await visit(251);
      heightOverrides.set(block(), 80);
      required(resized)([{ target: block() }]);
      await flush();
      expect(height(251)).toBe(80);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      scroller.scrollTop = 9000; await flush();
      await vi.advanceTimersByTimeAsync(1700); await flush();
      expect(isOffWindow(block())).toBe(true);
      expect(height(251)).toBe(70);
      vi.useRealTimers();
      // 251 自己到位（高 70）：再换出窗口，高度保持 70
      await visit(251);
      Object.defineProperty(block().querySelector('img'), 'complete', { configurable: true, get: () => true });
      required(block().querySelector('.md-image-status')).textContent = '';
      heightOverrides.set(block(), 70);
      required(resized)([{ target: block() }]);
      await flush();
      scroller.scrollTop = 9000; await flush();
      expect(isOffWindow(block())).toBe(true);
      expect(height(251)).toBe(70);
    } finally {
      vi.useRealTimers();
      if (realObserver === undefined) delete globals.ResizeObserver; else globals.ResizeObserver = realObserver;
    }
  });

  it('同一张图换窗重建后：加载之前 <img> 已按出图高度占位（width / height 属性 + data-reserved），迟到出图不再把其下已经呈现的正文推走', async () => {
    // 真机（010 US2）：点地图落到中段，视口里的图片段落先以加载态 45.8px 呈现，出图后撑到 141.6px，其后的锚点位移 96px
    let resized: ((entries: Array<{ target: Element }>) => void) | undefined;
    const globals = globalThis as { ResizeObserver?: unknown };
    const realObserver = globals.ResizeObserver;
    globals.ResizeObserver = class { constructor(callback: NonNullable<typeof resized>) { resized = callback; } observe() {} unobserve() {} disconnect() {} };
    try {
      const source = paragraphs(400).replace('Marker-251 paragraph text.', '![图片](pics/pic-251.png)');
      const { surface, scroller, view } = await open(source);
      const window_ = (surface as unknown as { window: { blockHeight(index: number): number } }).window;
      const visit = async (index: number): Promise<void> => { scroller.scrollTop = index * SLOT_PX - 200; await flush(); };
      const imgOf = (block: HTMLElement): HTMLImageElement => required(block.querySelector<HTMLImageElement>('img.md-image'));
      const nodeOf = (block: HTMLElement): HTMLElement => required(block.querySelector<HTMLElement>('.md-image-node'));
      // 图片到位：jsdom 不加载资源，按出图的终态给（已 complete、有本征尺寸），再派发 load
      const arrive = (block: HTMLElement): void => {
        Object.defineProperty(imgOf(block), 'complete', { configurable: true, get: () => true });
        Object.defineProperty(imgOf(block), 'naturalWidth', { configurable: true, value: 200 });
        Object.defineProperty(imgOf(block), 'naturalHeight', { configurable: true, value: 140 });
        imgOf(block).dispatchEvent(new Event('load'));
      };
      // 首次呈现：没出过图就没有尺寸可占——图片迟到出图，这一块从加载态高度撑到出图高度
      await visit(251);
      const first = required(childrenOf(view)[251]);
      expect(isOffWindow(first)).toBe(false);
      expect(imgOf(first).hasAttribute('width')).toBe(false);
      expect(nodeOf(first).dataset.reserved).toBeUndefined();
      expect(window_.blockHeight(251)).toBe(BLOCK_PX);
      arrive(first);
      heightOverrides.set(first, 141.6);
      required(resized)([{ target: first }]);
      await flush();
      expect(window_.blockHeight(251)).toBe(141.6);
      // 离开窗口再回来：块与图片节点都是新建的，地址还没解析、数据没加载——<img> 已带着出图高度占位，加载提示不占版面
      await visit(100);
      expect(isOffWindow(required(childrenOf(view)[251]))).toBe(true);
      await visit(251);
      const again = required(childrenOf(view)[251]);
      expect(again).not.toBe(first);
      expect(isOffWindow(again)).toBe(false);
      expect(imgOf(again).getAttribute('width')).toBe('200');
      expect(imgOf(again).getAttribute('height')).toBe('140');
      expect(nodeOf(again).dataset.reserved).toBe('true');
      expect(nodeOf(again).dataset.loading).toBe('true');
      expect(required(nodeOf(again).querySelector('.md-image-status')).textContent).not.toBe('');
      // 占位盒就是出图高度（引擎按 width / height 属性与 max-width / height:auto 排出 200×140）：布局表从呈现起即到位高度，出图前后不变
      heightOverrides.set(again, 141.6);
      required(resized)([{ target: again }]);
      await flush();
      expect(window_.blockHeight(251)).toBe(141.6);
      arrive(again);
      expect(imgOf(again).hasAttribute('width')).toBe(false); // 出图后撤掉占位，按自然尺寸呈现
      expect(nodeOf(again).dataset.reserved).toBeUndefined();
      required(resized)([{ target: again }]);
      await flush();
      expect(window_.blockHeight(251)).toBe(141.6);
    } finally {
      if (realObserver === undefined) delete globals.ResizeObserver; else globals.ResizeObserver = realObserver;
    }
  });

  it('公式还没出图的块离开窗口时也先留着：出图后量到真实高度再换出去；量过的高度不会被校准后的估算顶掉（高度记忆被挤出去也不行）', async () => {
    const { surface, scroller, view } = await open(paragraphs(400));
    const window_ = (surface as unknown as { window: { blockHeight(index: number): number; ranges: readonly { parent: number; first: number; last: number }[]; memory: { has(key: unknown): boolean; invalidate(): void }; keys: string[] } }).window;
    const height = (index: number): number => window_.blockHeight(index);
    const block = (): HTMLElement => required(childrenOf(view)[251]);
    scroller.scrollTop = 251 * SLOT_PX - 200; await flush();
    expect(isOffWindow(block())).toBe(false);
    // 这一块里有一条还没出图的公式
    const pending = document.createElement('span'); pending.className = 'md-render-preview'; pending.dataset.renderState = 'pending';
    block().append(pending);
    // 滚远：它被留着（单块区间），仍是真实呈现
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    scroller.scrollTop = 9000; await flush();
    expect(isOffWindow(block())).toBe(false);
    expect(window_.ranges.some(range => range.parent === -1 && range.first === 251 && range.last === 252)).toBe(true);
    // 出图了：下一次对齐把它换出窗口，高度是出图后的实测值（这里仍是 40：版面是假的）
    pending.remove();
    scroller.scrollTop = 9050; await flush();
    expect(isOffWindow(block())).toBe(true);
    expect(height(251)).toBe(40);
    // 高度记忆被挤出去（万块文档里 LRU 只有 2,048 条）之后触发重估：量过的高度原样保留
    const measured = height(100);
    window_.memory.invalidate();
    (window_ as unknown as { calibrate(type: string, ratio: number): void }).calibrate('paragraph', 1.9);
    (window_ as unknown as { reestimate(): void }).reestimate();
    expect(height(100)).toBe(measured);
    vi.useRealTimers();
  });

  it('留块的到期检查始终替最早到期的那一批安排：定时器已在时后加入的留块，期间不再滚动也会按各自的到期时刻被放走', async () => {
    const { surface, scroller, view } = await open(paragraphs(400));
    const window_ = (surface as unknown as { window: { windowRanges: readonly { parent: number; first: number; last: number }[] } }).window;
    const held = (index: number): boolean => window_.windowRanges.some(range => range.parent === -1 && range.first === index && range.last === index + 1);
    const markPending = (index: number): void => {
      const pending = document.createElement('span'); pending.className = 'md-render-preview'; pending.dataset.renderState = 'pending';
      required(childrenOf(view)[index]).append(pending);
    };
    const visit = async (index: number): Promise<void> => { scroller.scrollTop = index * SLOT_PX - 200; await flush(); };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      // 第一批：251 离开窗口被留，1.5 秒后到期
      await visit(251); markPending(251);
      scroller.scrollTop = 9000; await flush();
      expect(held(251)).toBe(true);
      // 半秒后回到另一处，151 离开窗口被留（2.0 秒时到期）：此刻第一批的定时器已在
      await vi.advanceTimersByTimeAsync(500);
      await visit(151); markPending(151);
      // 跳回文首：窗口连同上方余量都盖不到 151 了，它离开窗口被留
      scroller.scrollTop = 0; await flush();
      expect(held(151)).toBe(true);
      // 第一批到期：251 放走，151 还没到期、继续留着
      await vi.advanceTimersByTimeAsync(1200); await flush();
      expect(held(251)).toBe(false);
      expect(held(151)).toBe(true);
      // 期间没有任何滚动：151 到了自己的到期时刻同样被放走
      await vi.advanceTimersByTimeAsync(1500); await flush();
      expect(held(151)).toBe(false);
      expect(isOffWindow(required(childrenOf(view)[151]))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('主区间随滚动位置微调不算「有块该换出」：钉住块与留块到期才立即换窗，不因参照物补偿来回摆动', async () => {
    const { surface, scroller } = await open(paragraphs(600));
    const window_ = (surface as unknown as { window: { staleRanges(desired: unknown): boolean; ranges: readonly { parent: number; first: number; last: number }[] } }).window;
    // 只改主区间首尾（滚动位置微调后算出的目标）：现有主区间里的块仍都被盖着，不该判为「有块要换出」
    const main = required(window_.ranges.find(range => range.parent < 0));
    const shifted = [{ parent: -1, first: main.first + 2, last: main.last + 2 }];
    expect(window_.staleRanges(shifted)).toBe(false);
    // 一个不在目标里的独立单块区间（留块到期 / 钉住块离开选区）：要立即换出
    const stray = { parent: -1, first: main.last + 20, last: main.last + 21 };
    expect(window_.staleRanges([...shifted, stray])).toBe(false); // stray 不在现有区间里，无从「换出」
    // 直接构造现有区间里有一个目标不再包含的单块区间
    const holds = [{ parent: -1, first: main.first, last: main.last }, { parent: -1, first: main.last + 20, last: main.last + 21 }];
    (window_ as unknown as { ranges: unknown }).ranges = holds;
    expect(window_.staleRanges([shifted[0]])).toBe(true);
    expect(window_.staleRanges([shifted[0], { parent: -1, first: main.last + 20, last: main.last + 21 }])).toBe(false);
    expect(scroller.isConnected).toBe(true);
  });

  it('换窗途中量到视口顶之上的块已经变矮（尺寸通知还没派发）：按新高度补滚动位置，参照物补偿不把它撤回——读者眼前不动', async () => {
    const { surface, scroller, view, layout } = await open(paragraphs(400));
    const window_ = (surface as unknown as { window: { apply(ranges: unknown): void; desiredRanges(): unknown; measureShift: number } }).window;
    scroller.scrollTop = 200 * SLOT_PX; await flush();
    const anchorIndex = layout.topIndex(scroller), anchor = () => required(childrenOf(view)[anchorIndex]).getBoundingClientRect().top;
    const before = anchor(), top = scroller.scrollTop;
    // 视口顶之上的一块在同一任务里矮了 30px（DOM 已变、尺寸通知还没到）
    heightOverrides.set(required(childrenOf(view)[anchorIndex - 5]), BLOCK_PX - 30);
    window_.apply(window_.desiredRanges());
    await flush();
    expect(window_.measureShift).toBe(-30);
    // 假版面没有引擎的向下取整，合并占位的细段会比目标高出几个单位（真机由引擎取整吸收）；这里要抓的是那 30px 的撤回
    expect(Math.abs(anchor() - before)).toBeLessThan(0.5);
    expect(scroller.scrollTop).toBeCloseTo(top - 30, 6);
  });

  it('阅读面关闭窗口时，编辑面的独立开关不能在挂载时启用阅读窗口', async () => {
    const previous = isWindowingEnabled(), editing = isWindowEditingEnabled();
    try {
      setWindowingEnabled(false);
      setWindowEditingEnabled(true);
      const { surface, view } = await open(paragraphs(280));
      expect(surface.windowStats()?.active).toBe(false);
      expect(childrenOf(view).some(isOffWindow)).toBe(false);
      surface.setMode('wysiwyg');
      expect(surface.windowStats()?.active).toBe(true);
      surface.setMode('md');
      expect(surface.windowStats()?.active).toBe(false);
    } finally {
      setWindowingEnabled(previous);
      setWindowEditingEnabled(editing);
    }
  });

  it('窗口总开关：关闭回到整篇呈现（没有占位），再打开恢复窗口', async () => {
    const { surface, view } = await open(paragraphs(400));
    expect(surface.setWindowEnabled(false)).toBe(true);
    await flush();
    expect(childrenOf(view).some(isPlaceholder)).toBe(false);
    expect(surface.windowStats()?.active).toBe(false);
    expect(surface.setWindowEnabled(true)).toBe(true);
    await flush();
    expect(childrenOf(view).filter(isPlaceholder).length).toBeGreaterThan(300);
    expect(surface.windowStats()?.active).toBe(true);
  });

  it('形态切换：即时渲染与渲染预览都窗口化，切换只改可编辑态、不整篇重建', async () => {
    const { surface, kernel, view } = await open(paragraphs(400));
    // 渲染预览挂载即窗口化
    expect(surface.windowStats()?.active).toBe(true);
    const before = childrenOf(view);
    expect(before.filter(isPlaceholder).length).toBeGreaterThan(300);
    // 切到即时渲染：仍窗口化（真实块有界），只是可编辑——不整篇展开
    kernel.setMode('wysiwyg');
    await flush();
    expect(surface.windowStats()?.active).toBe(true);
    expect(childrenOf(view).filter(isPlaceholder).length).toBeGreaterThan(300);
    expect(view.editable).toBe(true);
    const after = childrenOf(view);
    // 不整篇重建：同一批顶层块元素还是原来那些（引用相同）
    expect(after.length).toBe(before.length);
    expect(after.every((element, index) => element === before[index])).toBe(true);
    // 切回渲染预览：窗口仍在、只读，元素的身份同样不变
    kernel.setMode('md');
    await flush();
    expect(surface.windowStats()?.active).toBe(true);
    expect(childrenOf(view).filter(isPlaceholder).length).toBeGreaterThan(300);
    expect(view.editable).toBe(false);
    expect(childrenOf(view).every((element, index) => element === after[index])).toBe(true);
  });

  it('离开窗口的块不接收迟到的结果；回到窗口后重新请求并正常着色', async () => {
    const pending: Array<(tokens: CodeToken[]) => void> = [];
    const highlight = vi.fn(() => {
      const { promise, resolve } = Promise.withResolvers<CodeToken[]>();
      pending.push(resolve); // 结果由用例在窗口外/回到窗口时补发
      return promise;
    });
    const { surface, scroller, view } = await open(paragraphs(300) + '```js\nconst late = 1;\n```\n', 'md', { code: { highlight } });
    expect(highlight).not.toHaveBeenCalled(); // 代码块在文末，还没进窗口
    scroller.scrollTop = 1e6;
    await flush();
    expect(highlight).toHaveBeenCalledTimes(1);
    const stale = required(view.dom.querySelector('.md-code-node'));
    scroller.scrollTop = 0;
    await flush();
    expect(stale.isConnected).toBe(false); // 离开窗口：视图被销毁、DOM 被摘下
    expect(required(surface.windowStats()).presented).toBeLessThan(40);
    pending[0]([]); // 迟到的结果
    await flush();
    scroller.scrollTop = 1e6;
    await flush();
    expect(highlight).toHaveBeenCalledTimes(2); // 回到窗口：重新请求
    pending[1]([{ from: 0, to: 5, classes: 'hljs-keyword' }]);
    await vi.waitFor(() => expect(view.dom.querySelector('.md-code-node .md-code-static code .hljs-keyword')?.textContent).toBe('const'));
  });

  it('载入入口：读屏 / 键盘用户把后面的内容一段一段换进窗口——线性、不回头、窗口始终有界，焦点跟着入口走', async () => {
    const { surface, scroller, view, host, layout } = await open(paragraphs(400));
    const control = (side: 'after' | 'before') => host.querySelector<HTMLButtonElement>(`.md-window-more-${side}`);
    expect(control('before')).toBeNull(); // 文首没有「前面」
    expect(control('after')?.textContent).toContain(String(400 - required(surface.windowStats()).presented)); // 入口的名字报出后面还有多少块
    const firstVisible: number[] = [];
    required(control('after')).focus(); // 聚焦即载入：读屏或 Tab 到这里
    await flush();
    firstVisible.push(layout.topIndex(scroller));
    expect(document.activeElement).toBe(control('after')); // 焦点在同一侧新的入口上
    for (let round = 0; round < 20 && control('after'); round++) {
      required(control('after')).click(); // 入口留着焦点：回车 / 读屏的「激活」再一次载入
      await flush();
      firstVisible.push(layout.topIndex(scroller));
      expect(required(surface.windowStats()).presented).toBeLessThan(140);
      if (!control('after')) { expect(document.activeElement).toBe(scroller); break; } // 读到文末：焦点留在阅读面上
      expect(document.activeElement).toBe(control('after'));
    }
    expect(control('after')).toBeNull(); // 读到文末：不再有入口
    expect(firstVisible.length).toBeGreaterThan(4);
    expect(firstVisible.length).toBeLessThan(12);
    for (let i = 1; i < firstVisible.length; i++) expect(firstVisible[i]).toBeGreaterThan(firstVisible[i - 1]);
    expect(isOffWindow(required(childrenOf(view)[399]))).toBe(false);
    // 入口不占高度：它在合并占位里，占位高度只由窗口外的块数决定
    const spacer = childrenOf(view).find(element => element.classList.contains('md-window-spacer'));
    expect(spacer?.querySelector('.md-window-more')).not.toBeNull();
  });

  it('载入入口：向前载入——视口停在先前已呈现内容的第一块之前，读者可以接着往上读', async () => {
    const { scroller, host, layout } = await open(paragraphs(400));
    scroller.scrollTop = 10000;
    await flush();
    const previousFirst = layout.topIndex(scroller);
    required(host.querySelector<HTMLButtonElement>('.md-window-more-before')).focus(); // 聚焦即载入
    await flush();
    // 向上挪了「余量 + 一屏」：余量 1,500px 之内的内容本来就在页面里（读屏能直接读到），再往前的内容这次才载入
    const moved = 10000 - scroller.scrollTop;
    expect(moved).toBeGreaterThanOrEqual(1500);
    expect(moved).toBeLessThanOrEqual(1500 + 2 * VIEWPORT_PX + SLOT_PX);
    expect(layout.topIndex(scroller)).toBeLessThan(previousFirst);
    expect(document.activeElement?.classList.contains('md-window-more-before')).toBe(true);
  });

  // ── spec 边界：外部修改自动刷新、尺寸 / 缩放变化（T007）────────────────────────────────────────────

  it('留块紧贴主区间（并成一段）时两端的「载入」入口都在：读屏 / 键盘用户一段一段读不断链', async () => {
    const { surface, scroller, view } = await open(paragraphs(400));
    const window_ = (surface as unknown as { window: { windowRanges: readonly { parent: number; first: number; last: number }[] } }).window;
    const markPending = (index: number): void => {
      const pending = document.createElement('span'); pending.className = 'md-render-preview'; pending.dataset.renderState = 'pending';
      required(childrenOf(view)[index]).append(pending);
    };
    const controls = () => [...scroller.querySelectorAll(`.${MORE_CLASS}`)].map(button => button.classList.contains(`${MORE_CLASS}-before`) ? 'before' : button.classList.contains(`${MORE_CLASS}-after`) ? 'after' : '?');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      // 窗口顶部那一串块都有未到位的内容；往下滚出一整段迟滞余量让窗口换一次（一次挪 19 块）：它们离开窗口被留着等出图，
      // 其中紧挨新主区间上沿的那一块与主区间并成一段
      scroller.scrollTop = 100 * SLOT_PX - 200; await flush();
      const firstTop = required(window_.windowRanges.find(range => range.parent === -1 && range.last > range.first + 1)).first;
      for (let index = firstTop; index < firstTop + 30; index++) markPending(index);
      let adjacent: number | null = null;
      for (let step = 0; step < 40 && adjacent === null; step++) {
        scroller.scrollTop = scroller.scrollTop + SLOT_PX; await flush();
        const main = required(window_.windowRanges.find(range => range.parent === -1 && range.last > range.first + 1));
        if (window_.windowRanges.some(range => range.parent === -1 && range.last === range.first + 1 && range.last === main.first)) adjacent = main.first;
      }
      expect(adjacent).not.toBeNull();
      // 修前：并成一段后首尾不再恰好等于主区间，两端入口一起消失
      expect(controls()).toEqual(['before', 'after']);
    } finally { vi.useRealTimers(); }
  });

  it('大表格从占位滚进窗口时才量列宽：换窗前它还是不进布局的占位，不量、不写进记忆；真实呈现后补量并锁进行', async () => {
    __forgetColumnWidthsForTest();
    const rows = Array.from({ length: 600 }, (_, index) => `| r${index} | ${'v'.repeat(index % 9 + 1)}${index} |`);
    const lead = 150; // 表格放得足够深：挂载时的临时区间（一屏加两倍余量）盖不到它，滚下去才从占位换进窗口
    const { surface, scroller, view } = await open('# T\n\n' + Array.from({ length: lead }, (_, index) => `段落 ${index}`).join('\n\n') + '\n\n| a | b |\n| --- | --- |\n' + rows.join('\n') + '\n\nafter\n');
    const window_ = (surface as unknown as { window: Record<string, unknown> & { lockColumns(sub: unknown): void; subs: Map<number, { container: ProseMirrorNode; columns: number[] }> } }).window;
    const calls: Array<{ placeholder: boolean; columnsAfter: number }> = [];
    const original = window_.lockColumns.bind(window_);
    window_.lockColumns = function (this: unknown, sub: { container: ProseMirrorNode; columns: number[] }): void {
      const position = [...window_.subs.entries()].find(([, value]) => value === sub)?.[0];
      const live = position === undefined ? null : view.nodeDOM(position);
      // hidden 在新 DOM 类型里是 boolean | "until-found"：占位判定只关心真值，按真值折算成布尔
      const liveElement = live as HTMLElement | null;
      const placeholder = !liveElement || Boolean(liveElement.hidden) || liveElement.classList.contains('md-window-ph');
      original(sub);
      calls.push({ placeholder, columnsAfter: sub.columns.length });
    } as typeof window_.lockColumns;
    const tableIndex = lead + 1; // 标题 + lead 段之后
    expect(isOffWindow(required(childrenOf(view)[tableIndex]))).toBe(true);
    scroller.scrollTop = tableIndex * SLOT_PX - 200; await flush();
    expect(isOffWindow(required(childrenOf(view)[tableIndex]))).toBe(false);
    // 换窗前那次（表格还是占位）确实被调到：此刻量不到可用宽度，不量（修前会按占位的 0 宽量出来并写进记忆）
    expect(calls.some(call => call.placeholder)).toBe(true);
    expect(calls.filter(call => call.placeholder).every(call => call.columnsAfter === 0)).toBe(true);
    // 真实呈现后补量：有界样本表测量各列最大单元格宽（列 0「r599」=40，列 1「vvvvvvvvv593」=80），经 <colgroup> 锁定列宽
    const sub = required([...window_.subs.values()].find(value => value.container.type.name === 'table'));
    expect(sub.columns).toEqual([40, 80]);
    const tableElement = required(childrenOf(view)[tableIndex]) as HTMLTableElement;
    expect(tableElement.style.tableLayout).toBe('fixed');
    expect([...tableElement.querySelectorAll(`colgroup[${WINDOW_COLGROUP_ATTR}="1"] col`)].map(col => (col as HTMLElement).style.width)).toEqual(['40px', '80px']);
  });

  it('换窗振荡熔断：目标区间来回振荡时，一个时间窗内换窗超过上限就停下并报告，不再无限换窗；scroll 事件清不掉计数', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // 熔断按时间窗计（500ms 内超过 24 次）。这里冻结时钟：整条微任务链在任何机器负载下都算作落在同一个时间窗里，
    // 触发的一定是时间窗熔断；不冻结时，满负载下真实时间会在链中途越过窗口，轮到另一条「单链 32 次」保险丝先触发。
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => 1_000);
    try {
      const { surface, scroller } = await open(paragraphs(400));
      interface OscillationGuard { recent: readonly number[]; cooling: boolean; breaks: number }
      const window_ = (surface as unknown as { window: Record<string, unknown> & { oscillationGuard: OscillationGuard; scheduleSync(): void } }).window;
      const originalApply = window_.apply as (ranges: unknown) => void;
      let applies = 0;
      window_.apply = function (this: unknown, ranges: unknown): void { applies++; originalApply.call(this, ranges); };
      // 振荡源：目标区间永远不是当前的主区间（换到哪边，下一轮目标就是另一边），迟滞与覆盖检查都挡不住
      window_.desiredRanges = function (this: unknown) {
        const main = required((this as { ranges: { parent: number; first: number; last: number }[] }).ranges.find(range => range.parent === -1));
        return main.first === 10 ? [{ parent: -1, first: 200, last: 250 }] : [{ parent: -1, first: 10, last: 60 }];
      };
      window_.scheduleSync();
      for (let i = 0; i < 4000; i++) await Promise.resolve();
      // 修前：微任务驱动的换窗没有上界，这一步会无限换下去（测试挂死）
      expect(applies).toBeGreaterThan(0);
      expect(applies).toBeLessThanOrEqual(40);
      expect(warn).toHaveBeenCalledOnce();
      expect(String(warn.mock.calls[0][0])).toContain('暂停换窗');
      expect(window_.oscillationGuard.breaks).toBe(1);
      expect(window_.oscillationGuard.cooling).toBe(true);
      // 时间窗按真实时刻计：scroll 与尺寸通知都清不掉冷却、也不重复报告
      scroller.dispatchEvent(new Event('scroll'));
      scroller.dispatchEvent(new Event('wheel'));
      for (let i = 0; i < 4000; i++) await Promise.resolve();
      expect(window_.oscillationGuard.cooling).toBe(true);
      expect(window_.oscillationGuard.breaks).toBe(1);
      expect(warn).toHaveBeenCalledOnce();
    } finally { warn.mockRestore(); clock.mockRestore(); }
  });

  it('文档在磁盘被外部修改后自动刷新：重挂的阅读面按整数行锚回到原来在读的那一块，窗口呈现照常正确', async () => {
    const source = paragraphs(600);
    const first = await open(source);
    first.scroller.scrollTop = 433 * SLOT_PX + 20; // 读到第 433 块，块内偏移 20px
    await flush();
    const reading = first.layout.topIndex(first.scroller);
    // 宿主离开旧视图时记下的锚是整数行（view-router 的 switchAnchor），重挂后经标题桥落到阅读面
    const line = Math.max(1, Math.round(required(first.surface.sourceAnchorLine())));
    // 外部修改：读的地方之前有一段被别的程序改写（行数不变），文末追加了新内容
    const changed = source.replace('Marker-120 paragraph text.', 'Marker-120 paragraph rewritten by another program.') + '## H-tail\n\nTail paragraph added on disk.\n\n';
    first.surface.destroy();
    // 重挂：新内核 + 新阅读面（与宿主重挂同一路径），同一套假版面
    const host = document.createElement('div');
    document.body.append(host);
    const kernel = createMarkdownKernel({ mode: 'md', source: changed });
    const surface = new MarkdownSurface(host, 'C:\\doc.md', kernel);
    mounted.push(surface);
    await flush();
    const scroller = host.querySelector('.md-pm-scroll') as HTMLElement;
    expect(surface.getContent()).toBe(changed);
    expect(childrenOf(required(kernel.view))).toHaveLength(602);
    surface.scrollToSourceLine(line);
    await flush();
    // 落地之后才取：换窗时 ProseMirror 原位重建节点视图，跳转前取到的元素已被替换
    const children = childrenOf(required(kernel.view));
    const top = first.layout.topIndex(scroller);
    // 回到同一块（或紧邻的一块：整数行锚本身有半行量化）；那一块真实呈现，原来的段落还在原处
    expect(Math.abs(top - reading)).toBeLessThanOrEqual(1);
    expect(isPlaceholder(children[top])).toBe(false);
    expect(children[reading].textContent).toBe('Marker-433 paragraph text.');
    expect(scroller.scrollTop - top * SLOT_PX).toBeGreaterThanOrEqual(0);
    expect(scroller.scrollTop - top * SLOT_PX).toBeLessThan(BLOCK_PX);
    // 窗口呈现照常：有界、占位记账对得上、滚动条总高与整篇呈现相同
    const stats = required(surface.windowStats());
    expect(stats.active).toBe(true);
    expect(stats.presented).toBeGreaterThan(10);
    expect(stats.presented).toBeLessThan(140);
    expect(stats.presented + stats.placeholders).toBe(602);
    expect(Math.abs(scroller.scrollHeight - 602 * SLOT_PX)).toBeLessThanOrEqual(GAP_PX);
  });

  it('容器变窄与字号缩放触发 relayout：实测值作废重估后，视口顶仍是原来在读的那一块（块内偏移不变），窗口照常有界', async () => {
    let resized: ((entries: Array<{ target: Element }>) => void) | undefined;
    const globals = globalThis as { ResizeObserver?: unknown };
    const realObserver = globals.ResizeObserver;
    globals.ResizeObserver = class { constructor(callback: NonNullable<typeof resized>) { resized = callback; } observe() {} unobserve() {} disconnect() {} };
    try {
      const { surface, scroller, layout } = await open(paragraphs(900));
      // 先停在 300 附近让那一带量准，再跳到 600：窗口外上方的那些块记的是实测高度（50px），
      // 重估后回到估算（34.5px）——上方合并占位会矮掉上千像素，不保位的话读者就被甩开几十块
      scroller.scrollTop = 300 * SLOT_PX;
      await flush();
      scroller.scrollTop = 600 * SLOT_PX + 15;
      await flush();
      expect(layout.topIndex(scroller)).toBe(600);
      expect(layout.offsetInTop(scroller)).toBeCloseTo(15, 6);
      const bounded = () => {
        const stats = required(surface.windowStats());
        expect(stats.active).toBe(true);
        expect(stats.presented).toBeGreaterThan(10);
        expect(stats.presented).toBeLessThan(140);
        expect(stats.presented + stats.placeholders).toBe(900);
      };
      bounded();

      // ① 容器变窄：滚动容器的尺寸通知触发 relayout
      layout.setWidth(560);
      required(resized)([{ target: scroller }]);
      await flush();
      expect(layout.topIndex(scroller)).toBe(600);
      expect(layout.offsetInTop(scroller)).toBeCloseTo(15, 6);
      expect(Math.abs(scroller.scrollHeight - 900 * SLOT_PX)).toBeLessThanOrEqual(GAP_PX);
      bounded();

      // ② 字号放大 25%：块高与间隙都按比例变。与原生滚动锚定同一口径——块顶边留在原处，块内偏移不变
      layout.setScale(1.25);
      document.documentElement.style.setProperty('--md-fs-pm', '18.75px'); // 宿主改字号就是改根元素上的这个变量
      await flush(); // 观察器在微任务里触发 relayout
      expect(layout.topIndex(scroller)).toBe(600);
      expect(layout.offsetInTop(scroller)).toBeCloseTo(15, 6);
      expect(Math.abs(scroller.scrollHeight - 900 * SLOT_PX * 1.25)).toBeLessThanOrEqual(GAP_PX * 1.25);
      bounded();
      // 重排之后继续滚动，窗口照常跟随
      scroller.scrollTop = 700 * SLOT_PX * 1.25 + 5;
      await flush();
      expect(layout.topIndex(scroller)).toBe(700);
      bounded();
    } finally {
      document.documentElement.style.removeProperty('--md-fs-pm');
      if (realObserver === undefined) delete globals.ResizeObserver; else globals.ResizeObserver = realObserver;
    }
  });

  /** 万块级文档走分批重估（超过 2,000 块）：等读者停手才起跑、批次之间让帧，这里用假定时器与假帧驱动到收敛。 */
  type BatchedWindow = {
    blockHeight(index: number): number; calibration: Map<string, number>; reestimateCursor: number;
    table: { heightMeasured(index: number): boolean };
    memory: { invalidate(): void }; calibrate(type: string, ratio: number): void; reestimate(): void; noteMaterializeStart(): void;
  };
  /** 分批重估的空闲延迟（与 block-window.ts 的 REESTIMATE_IDLE_MS 同值）。 */
  const REESTIMATE_IDLE_MS = 400;
  // vi.useFakeTimers 的 toFake 只接受时钟方法名的联合类型（vitest 未导出它）：按字面量联合收窄
  const BATCHED_TIMERS: ('requestAnimationFrame' | 'cancelAnimationFrame' | 'setTimeout' | 'clearTimeout' | 'performance')[] =
    ['requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout', 'performance'];
  const batchedWindow = (surface: { windowStats(): unknown }): BatchedWindow => (surface as unknown as { window: BatchedWindow }).window;
  /** 先让等起跑的定时器到点（若有），再逐帧推进到在途的分批重估收敛。 */
  const settleReestimate = async (window_: BatchedWindow): Promise<void> => {
    await vi.advanceTimersByTimeAsync(REESTIMATE_IDLE_MS + 20); await flush();
    for (let frame = 0; frame < 600 && window_.reestimateCursor >= 0; frame++) { await vi.advanceTimersByTimeAsync(20); await flush(); }
    expect(window_.reestimateCursor).toBe(-1);
  };

  it('分批重估：没量过的块按「上次写入估算时的系数」重写（与一次做完的路径同一结果）；停用（整篇呈现）后在途批次作废，不再改滚动位置', async () => {
    vi.useFakeTimers({ toFake: BATCHED_TIMERS });
    try {
      const { surface, scroller } = await open(paragraphs(2400));
      const window_ = batchedWindow(surface);
      await settleReestimate(window_); // 挂载时那一轮跑完
      scroller.scrollTop = 600 * SLOT_PX + 5;
      await flush();
      await settleReestimate(window_);
      // 501 与 2301 从没进过窗口：它们的槽是「估算 × 系数」（记忆作废后），不是实测值。夹具里 10 的倍数是标题块，只校准了段落
      window_.memory.invalidate();
      expect(window_.table.heightMeasured(501)).toBe(false);
      expect(window_.table.heightMeasured(2301)).toBe(false);
      const factorBefore = required(window_.calibration.get('paragraph'));
      const estimate = window_.blockHeight(2301) / factorBefore;
      window_.calibrate('paragraph', 1.9);
      const factorAfter = required(window_.calibration.get('paragraph'));
      expect(factorAfter / factorBefore).toBeGreaterThan(1.05);
      window_.reestimate();
      expect(window_.reestimateCursor).toBe(-1); // 等读者停手才起跑：此刻只是排了个起跑定时器
      await settleReestimate(window_);
      // 修前：批次里拿「批次开始时的系数快照」作比较，一块都不会重写，收敛时却把新系数记成「已应用」
      expect(window_.blockHeight(501)).toBeCloseTo(estimate * factorAfter, 0);
      expect(window_.blockHeight(2301)).toBeCloseTo(estimate * factorAfter, 0);
      // 在途批次撞上停用：批次作废，滚动位置不再被布局表的估算差值改写（整篇呈现时布局表不驱动版面）
      window_.calibrate('paragraph', 0.6);
      window_.reestimate();
      await vi.advanceTimersByTimeAsync(REESTIMATE_IDLE_MS + 20); await flush();
      expect(window_.reestimateCursor).toBeGreaterThan(0);
      surface.setWindowEnabled(false);
      expect(window_.reestimateCursor).toBe(-1);
      const top = scroller.scrollTop;
      for (let frame = 0; frame < 30; frame++) { await vi.advanceTimersByTimeAsync(20); await flush(); }
      expect(scroller.scrollTop).toBe(top);
    } finally { vi.useRealTimers(); }
  });

  it('分批重估途中系数又变了：前半批不记成「已应用」，收敛前按最新系数从头再过一遍', async () => {
    vi.useFakeTimers({ toFake: BATCHED_TIMERS });
    try {
      const { surface } = await open(paragraphs(2400));
      const window_ = batchedWindow(surface);
      await settleReestimate(window_);
      window_.memory.invalidate();
      expect(window_.table.heightMeasured(501)).toBe(false);
      const estimate = window_.blockHeight(2301) / required(window_.calibration.get('paragraph'));
      window_.calibrate('paragraph', 1.4);
      window_.reestimate();
      await vi.advanceTimersByTimeAsync(REESTIMATE_IDLE_MS + 20); await flush(); // 起跑定时器到点、第一批跑完 // 第一批（0–400）之后系数再变
      window_.calibrate('paragraph', 2.6);
      const latest = required(window_.calibration.get('paragraph'));
      await settleReestimate(window_);
      // 系数变化之前刚过的第二批里的第 501 块，与之后的第 2301 块，都按最新系数重估
      expect(window_.blockHeight(501)).toBeCloseTo(estimate * latest, 0);
      expect(window_.blockHeight(2301)).toBeCloseTo(estimate * latest, 0);
      expect(window_.calibration.get('paragraph')).toBe(latest);
    } finally { vi.useRealTimers(); }
  });

  it('分批重估途中排版环境变了（容器变窄）：在途批次作废，按新环境的系数重来，不等旧批次跑完', async () => {
    let resized: ((entries: Array<{ target: Element }>) => void) | undefined;
    const globals = globalThis as { ResizeObserver?: unknown };
    const realObserver = globals.ResizeObserver;
    globals.ResizeObserver = class { constructor(callback: NonNullable<typeof resized>) { resized = callback; } observe() {} unobserve() {} disconnect() {} };
    vi.useFakeTimers({ toFake: BATCHED_TIMERS });
    try {
      const { surface, scroller, layout } = await open(paragraphs(2400));
      const window_ = batchedWindow(surface);
      await settleReestimate(window_);
      scroller.scrollTop = 600 * SLOT_PX + 5;
      await flush();
      await settleReestimate(window_);
      window_.memory.invalidate();
      expect(window_.table.heightMeasured(501)).toBe(false);
      expect(window_.table.heightMeasured(2301)).toBe(false);
      const estimate = window_.blockHeight(2301) / required(window_.calibration.get('paragraph'));
      // 系数抬到远偏离真实值（段落实测 40 / 估算 34.5 ≈ 1.16），让「旧批次的系数」与「重排后重新量出的系数」分得开
      window_.calibrate('paragraph', 3);
      window_.reestimate();
      await vi.advanceTimersByTimeAsync(REESTIMATE_IDLE_MS + 20); await flush(); // 起跑定时器到点、第一批跑完
      expect(window_.reestimateCursor).toBeGreaterThan(0);
      layout.setWidth(560);
      required(resized)([{ target: scroller }]);
      await flush();
      await settleReestimate(window_);
      const fresh = required(window_.calibration.get('paragraph'));
      expect(fresh).toBeLessThan(1.6);
      // 第一批范围（0–400）里的块在整表重建之后不会被旧批次重访：同样按新环境的系数，而不是重建时的裸估算
      expect(window_.table.heightMeasured(101)).toBe(false);
      expect(window_.blockHeight(101)).toBeCloseTo(estimate * fresh, 0);
      expect(window_.blockHeight(501)).toBeCloseTo(estimate * fresh, 0);
      expect(window_.blockHeight(2301)).toBeCloseTo(estimate * fresh, 0);
      expect(required(surface.windowStats()).presented).toBeLessThan(140);
    } finally {
      vi.useRealTimers();
      if (realObserver === undefined) delete globals.ResizeObserver; else globals.ResizeObserver = realObserver;
    }
  });

  it('分批重估途中文档变短（删掉 10 块）：旧批次立即作废（它拿的是旧文档的块序号），随后按新文档从头重估', async () => {
    vi.useFakeTimers({ toFake: BATCHED_TIMERS });
    setWindowEditingEnabled(true); // 可编辑形态才会真的改文档（渲染预览是只读的，改文档的事务被丢弃）
    try {
      const { surface, view } = await open(paragraphs(2400), 'wysiwyg');
      const window_ = batchedWindow(surface);
      await settleReestimate(window_);
      window_.memory.invalidate();
      const estimate = window_.blockHeight(2301) / required(window_.calibration.get('paragraph'));
      window_.calibrate('paragraph', 1.8);
      window_.reestimate();
      await vi.advanceTimersByTimeAsync(REESTIMATE_IDLE_MS + 20); await flush(); // 起跑定时器到点、第一批跑完
      expect(window_.reestimateCursor).toBeGreaterThan(0);
      const doc = view.state.doc;
      let from = 0, to = 0;
      for (let index = 0; index < 1000; index++) from += doc.child(index).nodeSize;
      to = from;
      for (let index = 0; index < 10; index++) to += doc.child(1000 + index).nodeSize;
      view.dispatch(view.state.tr.delete(from, to));
      expect(view.state.doc.childCount).toBe(2390);
      // 派发是同步的：控制器在文档更新的同一轮里就作废了旧批次，不等随后的对齐
      expect(window_.reestimateCursor).toBe(-1);
      // 随后的对齐量出新的系数，另起一轮分批重估：收敛后没量过的块都按最终系数
      await flush();
      await settleReestimate(window_);
      const factor = required(window_.calibration.get('paragraph'));
      expect(window_.table.heightMeasured(2291)).toBe(false);
      expect(window_.blockHeight(2291)).toBeCloseTo(estimate * factor, 0);
      expect(required(surface.windowStats()).presented + required(surface.windowStats()).placeholders).toBe(2390);
    } finally { vi.useRealTimers(); setWindowEditingEnabled(false); }
  });

  it('分批重估等读者停手再起跑：每次新的校准变化都把起跑时间往后推（连续落点 / 滚动期间不动布局表），停手后一轮做完', async () => {
    vi.useFakeTimers({ toFake: BATCHED_TIMERS });
    try {
      const { surface } = await open(paragraphs(2400));
      const window_ = batchedWindow(surface);
      await settleReestimate(window_);
      window_.memory.invalidate();
      const estimate = window_.blockHeight(2301) / required(window_.calibration.get('paragraph'));
      const settled = window_.blockHeight(2301);
      // 修前：校准一变就立刻起跑，读者每次落点都触发一整轮（真机 4 秒 19 轮），每批补滚动位置又引来二次换窗
      window_.calibrate('paragraph', 1.5);
      window_.reestimate();
      await vi.advanceTimersByTimeAsync(300); await flush();
      expect(window_.reestimateCursor).toBe(-1);
      expect(window_.blockHeight(2301)).toBe(settled);
      window_.calibrate('paragraph', 1.9); // 还在交互：起跑时间往后推
      window_.reestimate();
      await vi.advanceTimersByTimeAsync(300); await flush();
      expect(window_.reestimateCursor).toBe(-1);
      expect(window_.blockHeight(2301)).toBe(settled);
      // 停手满 400ms：起跑并收敛（2,400 块 ÷ 400 = 6 批，约 100ms）
      await settleReestimate(window_);
      const factor = required(window_.calibration.get('paragraph'));
      expect(factor / (settled / estimate)).toBeGreaterThan(1.05); // 系数确实变了，重写不是空转
      expect(window_.blockHeight(2301)).toBeCloseTo(estimate * factor, 0);
      // 在途的批次撞上读者落点（选区追加事务触发的换入）：先停下、重新等停手，停手后从头做完
      window_.calibrate('paragraph', 1.2);
      window_.reestimate();
      await vi.advanceTimersByTimeAsync(REESTIMATE_IDLE_MS + 20); await flush();
      expect(window_.reestimateCursor).toBeGreaterThan(0);
      window_.noteMaterializeStart();
      expect(window_.reestimateCursor).toBe(-1);
      await vi.advanceTimersByTimeAsync(300); await flush();
      expect(window_.reestimateCursor).toBe(-1);
      await settleReestimate(window_);
      expect(window_.blockHeight(2301)).toBeCloseTo(estimate * required(window_.calibration.get('paragraph')), 0);
    } finally { vi.useRealTimers(); }
  });

  it('「整篇呈现一个本该窗口化的文档」的判定：窗口化时为假，关闭窗口后为真，重新开启又为假；不窗口化的小文档恒为假', async () => {
    const { isWholeDocumentPresentation } = await import('../src/markdown-view/pm/window/window-plugin');
    const { surface, view } = await open(paragraphs(400));
    expect(isWholeDocumentPresentation(view)).toBe(false);
    surface.setWindowEnabled(false); await flush();
    expect(isWholeDocumentPresentation(view)).toBe(true);
    surface.setWindowEnabled(true); await flush();
    expect(isWholeDocumentPresentation(view)).toBe(false);
    const small = await open('短文档\n\n只有几段。\n\n');
    expect(small.surface.windowStats()).toBeNull();
    expect(isWholeDocumentPresentation(small.view)).toBe(false);
  });

  it('容器上方反复增删段落（即时渲染里按回车）：旧位置上的二级窗口表被丢弃而不是改建成别的块，表里始终只有那张列表', async () => {
    setWindowEditingEnabled(true);
    try {
      // 300 项的列表：单个容器的直接子块过 256，文档因此窗口化，列表带二级窗口
      const list = Array.from({ length: 300 }, (_, index) => `- item ${index}`).join('\n');
      const { surface, view, scroller } = await open(`a\n\nb\n\nc\n\n${list}\n\nd\n\ne\n\nf\n`, 'wysiwyg');
      await flush();
      scroller.scrollTop = 500;
      await flush();
      const window_ = (surface as unknown as { window: { subs: Map<number, { container: ProseMirrorNode }> } }).window;
      const listPos = (doc: ProseMirrorNode): number => {
        let at = 0;
        for (let index = 0; index < doc.childCount; index++) { if (doc.child(index).type.name === 'bullet_list') return at; at += doc.child(index).nodeSize; }
        return -1;
      };
      expect(window_.subs.size).toBe(1);
      expect([...window_.subs.values()][0].container.type.name).toBe('bullet_list');
      // 在列表前按 5 次回车（每次插入一个空段落）：列表的位置每次后移一块
      for (let round = 0; round < 5; round++) {
        const doc = view.state.doc;
        view.dispatch(view.state.tr.insert(listPos(doc), view.state.schema.node('paragraph')));
        await flush();
      }
      // 修前：旧位置的表被改建成「那个位置上的段落」的表并永久留下，表里的条目随编辑次数线性增长
      expect(window_.subs.size).toBe(1);
      const [sub] = [...window_.subs.values()];
      expect(sub.container).toBe(view.state.doc.child(3 + 5));
      expect(required(surface.windowStats()).presented).toBeLessThan(140);
    } finally { setWindowEditingEnabled(false); }
  });
});
