// @vitest-environment jsdom
import { required } from './required';
import { afterEach, expect, it, vi } from 'vitest';
import { mountOutlineRows } from '../src/shell/outline';
import { shellSection, shellSource, withOptionalCtx } from './shell-sources';
import { symbolsFromText } from '../src/shell/panels';

vi.mock('../src/common/ipc', () => ({
  checksum: async () => '',
  findInFiles: async () => ({ files: [], scanned: 0, skipped: [], skippedCount: 0, limits: [], cancelled: false }),
  findCancel: async () => {},
  textSave: async () => ({ len: 0 }),
  normalizeSave: async () => 0,
  textLines: async () => [],
  textOpen: async () => ({ totalLines: 0 }),
}));

afterEach(() => vi.unstubAllGlobals());
it('编辑面大纲解析当前未保存的标题：与 PM 文档同一解析口径（Setext 下划线恢复为标题），围栏内伪标题不出现', async () => {
  // 006 按新需求替换（test-baseline §3「Setext 禁用」→「Setext 恢复」）：`标题` + 下划长划线 = 二级标题，进大纲
  const { sourceHeadings } = await import('../src/markdown-view/pm/navigation');
  expect(sourceHeadings('# Changed\n\nSecond\n---\n').map(h => [h.plain, h.level, h.line])).toEqual([['Changed', 1, 1], ['Second', 2, 3]]);
  expect(sourceHeadings('# 真\n\n```md\n# 伪\n```\n').map(h => h.plain)).toEqual(['真']);
});

it('源码态 Markdown 大纲读未保存的缓冲（≤5000 行），更大文件退回磁盘符号路径（旧文档 Worker 已随管线退役）', () => {
  // 旧 MarkdownDocumentClient / Worker 增量索引随旧渲染管线退役（006 T072）：源码大纲改用 PM 的 markdown-it 解析器
  //（按需动态加载，壳层静态图不含 ProseMirror），口径与 PM 文档一致。
  const section = shellSection(shellSource('sidebar-host'), "if (tab.language === 'Markdown' && isSourceView(ctx.state.currentView)", '} else if (isSourceView(ctx.state.currentView)');
  expect(section).toContain('doc.lines <= 5000');
  expect(section).toContain('snapshotDocument(doc)'); // 读编辑器当前文档（未保存内容），不是磁盘
  expect(section).toContain("import('../markdown-view/pm/navigation')");
  expect(section).toContain("if (hasEmojiShortcode(text)) await ensureEmojiTable(text)");
  expect(section).toMatch(withOptionalCtx('sourceHeadings(text).map(h => ({ line: h.line, name: h.plain, kind: `H$' + '{h.level}` }))'));
  for (const src of [shellSource('sidebar-host'), shellSource('app'), shellSource('adapters/text-markdown-adapters')]) {
    expect(src).not.toMatch(/from '\.\.\/markdown-view\/(document-client|headings|document-worker)'/);
  }
});

it('侧栏外层滚动时标题DOM数量有界，滚动后正确定位并释放监听', async () => {
  const scroller = document.createElement('div');
  scroller.className = 'sidebar-body';
  Object.defineProperty(scroller, 'clientHeight', { value: 600 });
  const host = document.createElement('div');
  Object.defineProperty(host, 'clientHeight', { value: 120000 * 24 });
  scroller.append(host);
  const open = vi.fn();
  const list = mountOutlineRows(host, Array.from({ length: 120000 }, (_, i) => ({ line: i + 1, name: `H${i}` })), open);
  expect(host.querySelectorAll('.sym-item').length).toBeLessThan(40);
  scroller.scrollTop = 24000;
  scroller.dispatchEvent(new Event('scroll'));
  // 滚动事件只标脏：帧内集中读一次几何后再重绘（010 US5）
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  const first = required(host.querySelector<HTMLElement>('.sym-item'));
  expect(first.dataset.line).toBe('995');
  first.click();
  expect(open).toHaveBeenCalledWith(994);
  list.dispose();
  scroller.scrollTop = 0;
  scroller.dispatchEvent(new Event('scroll'));
  expect(required(host.querySelector<HTMLElement>('.sym-item')).dataset.line).toBe('995');
});

it('代码大纲从缓冲文本提取符号（Lezer JS 与正则 Python 路径）', async () => {
  const { loadHighlightParser } = await import('../src/text-view/highlight');
  await loadHighlightParser('JavaScript');
  const js = symbolsFromText('function alpha() {}\nclass Beta {}\n', 'JavaScript');
  expect(js.map(s => s.name)).toEqual(expect.arrayContaining(['alpha', 'Beta']));
  expect(js).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'alpha', line: 1 }),
    expect.objectContaining({ name: 'Beta', line: 2 }),
  ]));
  const py = symbolsFromText('def foo():\n    pass\n\nclass Bar:\n    pass\n', 'Python');
  expect(py.map(s => s.name)).toEqual(['foo', 'Bar']);
  expect(py[0].line).toBe(1);
});
