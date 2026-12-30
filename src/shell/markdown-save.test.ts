import { describe, expect, it, vi } from 'vitest';
import { MarkdownKernel } from '../markdown-view/pm/kernel';
import { parseMarkdown } from '../markdown-view/pm/markdown-parser';
import { writeMarkdown } from '../markdown-view/pm/markdown-writer';
import { buildSourceSpans } from '../markdown-view/pm/source-spans';
import { reviewMarkdownWrite } from '../markdown-view/pm/write-review';
import { MarkdownSaveQueue } from './markdown-save';

function fixture() {
  const kernel = new MarkdownKernel({ mode: 'wysiwyg', source: 'one\r\n\r\ntwo', doc: parseMarkdown('one\n\ntwo'), write: writeMarkdown });
  const queue = new MarkdownSaveQueue();
  const onSaved = vi.fn();
  return { kernel, queue, onSaved };
}

describe('MarkdownSaveQueue', () => {
  it('排队时撤销到原文也要等前一版写完再保存，不能提前报告已保存', async () => {
    const { kernel, queue, onSaved } = fixture();
    let finish!: () => void;
    const write = vi.fn(async (text: string) => {
      if (text.startsWith('A')) await new Promise<void>(resolve => { finish = resolve; });
      return { len: text.length, modifiedMs: 1 };
    });
    const request = { kernel, write, onSaved, isCurrent: () => true, newline: 'crlf' };
    kernel.dispatch(kernel.state.tr.insertText('A', 1));
    const first = queue.save(request);
    await Promise.resolve();
    kernel.dispatch(kernel.state.tr.delete(1, 2));
    expect(kernel.dirty).toBe(false);
    const second = queue.save(request);
    finish();
    expect(await first).toBe(false);
    expect(await second).toBe(true);
    expect(write.mock.calls.map(([text]) => text)).toEqual(['Aone\r\n\r\ntwo', 'one\r\n\r\ntwo']);
    expect(kernel.dirty).toBe(false);
    kernel.destroy();
  });
  it('skips a clean document and preserves its original text', async () => {
    const { kernel, queue, onSaved } = fixture();
    const write = vi.fn(async () => ({ len: 3, modifiedMs: 1 }));
    expect(await queue.save({ kernel, write, onSaved, isCurrent: () => true })).toBe(true);
    expect(write).not.toHaveBeenCalled();
    expect(kernel.getMarkdown()).toBe('one\r\n\r\ntwo');
  });

  it('serializes writes and preserves edits made during an earlier save', async () => {
    const { kernel, queue, onSaved } = fixture();
    let finish!: (stat: { len: number; modifiedMs: number }) => void;
    const write = vi.fn<(body: string) => Promise<{ len: number; modifiedMs: number }>>()
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ len: 1, modifiedMs: 2 });
    const request = { kernel, write, onSaved, isCurrent: () => true, newline: 'crlf' };
    kernel.dispatch(kernel.state.tr.insertText('A', 1));
    const first = queue.save(request);
    await Promise.resolve();
    kernel.dispatch(kernel.state.tr.insertText('B', 2));
    const second = queue.save(request);
    finish({ len: 1, modifiedMs: 1 });
    expect(await first).toBe(false);
    expect(await second).toBe(true);
    expect(write.mock.calls).toEqual([['Aone\r\n\r\ntwo'], ['ABone\r\n\r\ntwo']]);
    expect(onSaved.mock.calls.map(([, clean]) => clean)).toEqual([false, true]);
    expect(kernel.dirty).toBe(false);
  });

  it('leaves failed edits dirty and allows retry after the rejected write', async () => {
    const { kernel, queue, onSaved } = fixture();
    const write = vi.fn().mockRejectedValueOnce(new Error('write failed')).mockResolvedValueOnce({ len: 4, modifiedMs: 2 });
    const request = { kernel, write, onSaved, isCurrent: () => true };
    kernel.dispatch(kernel.state.tr.insertText('A', 1));
    await expect(queue.save(request)).rejects.toThrow('write failed');
    expect(kernel.dirty).toBe(true);
    expect(onSaved).not.toHaveBeenCalled();
    await expect(queue.save(request)).resolves.toBe(true);
    await queue.drain(kernel);
  });
});

/** 带参数类型的写盘替身：mock.calls[i][0] 即写出的字节。 */
const writeMock = () => vi.fn<(body: string) => Promise<{ len: number; modifiedMs: number }>>(async () => ({ len: 1, modifiedMs: 1 }));

/** 即时渲染编辑一段后经保存队列写出的字节（LF 文件：newline 缺省）。 */
async function savedBytesAfterEdit(source: string, newline?: 'crlf' | 'cr'): Promise<{ written: string; kernel: MarkdownKernel }> {
  const kernel = new MarkdownKernel({ mode: 'wysiwyg', source, doc: parseMarkdown(source), write: writeMarkdown });
  const queue = new MarkdownSaveQueue();
  const write = writeMock();
  kernel.dispatch(kernel.state.tr.insertText('A', 1));
  expect(kernel.dirty).toBe(true);
  await queue.save({ kernel, write, onSaved: vi.fn(), isCurrent: () => true, newline });
  return { written: write.mock.calls[0]![0], kernel };
}

describe('Markdown 末尾换行保持', () => {
  it('原文件以 LF 结尾：编辑保存后仍恰好以一个换行结尾（LF 文件）', async () => {
    const { written, kernel } = await savedBytesAfterEdit('one\n\ntwo\n');
    expect(written).toBe('Aone\n\ntwo\n');
    expect(written.endsWith('\n')).toBe(true);
    expect(written.endsWith('\n\n')).toBe(false);
    expect(kernel.hasTrailingNewline).toBe(true);
    expect(kernel.getMarkdown()).toBe('Aone\n\ntwo\n');
  });

  it('原文件以 CRLF 结尾：内核按 toLf 后判定，保存层转回 CRLF 后恰好一个行尾', async () => {
    // 即使未经 toLf 的 CRLF 源文本直达内核（既有 fixture 同形），末尾换行判定同样成立
    const kernel = new MarkdownKernel({ mode: 'wysiwyg', source: 'one\r\n\r\ntwo\r\n', doc: parseMarkdown('one\n\ntwo\n'), write: writeMarkdown });
    const write = writeMock();
    kernel.dispatch(kernel.state.tr.insertText('A', 1));
    await new MarkdownSaveQueue().save({ kernel, write, onSaved: vi.fn(), isCurrent: () => true, newline: 'crlf' });
    expect(kernel.hasTrailingNewline).toBe(true);
    expect(write.mock.calls[0]![0]).toBe('Aone\r\n\r\ntwo\r\n');
  });

  it('原文件以 CR 结尾同理', async () => {
    const kernel = new MarkdownKernel({ mode: 'wysiwyg', source: 'one\r\rtwo\r', doc: parseMarkdown('one\n\ntwo\n'), write: writeMarkdown });
    const write = writeMock();
    kernel.dispatch(kernel.state.tr.insertText('A', 1));
    await new MarkdownSaveQueue().save({ kernel, write, onSaved: vi.fn(), isCurrent: () => true, newline: 'cr' });
    expect(kernel.hasTrailingNewline).toBe(true);
    expect(write.mock.calls[0]![0]).toBe('Aone\r\rtwo\r');
  });

  it('原文件无末尾换行：保存后不添加', async () => {
    const { written, kernel } = await savedBytesAfterEdit('one\n\ntwo');
    expect(kernel.hasTrailingNewline).toBe(false);
    expect(written).toBe('Aone\n\ntwo');
    expect(written.endsWith('\n')).toBe(false);
  });

  it('原文件有多个末尾换行：编辑保存后逐字保留原有尾换行，不压一', async () => {
    const { written } = await savedBytesAfterEdit('one\n\ntwo\n\n\n');
    expect(written).toBe('Aone\n\ntwo\n\n\n');
  });

  it('reviewWrite 检测到未改源段被意外重写或语义漂移时阻止覆盖原件', async () => {
    const kernel = new MarkdownKernel({
      mode: 'wysiwyg',
      source: '# Title\n\nKeep me  \n\n[ref]: https://example.invalid/a\n\n\n',
      doc: parseMarkdown('# Title\n\nKeep me  \n\n[ref]: https://example.invalid/a\n\n\n'),
      write: writeMarkdown,
    });
    const queue = new MarkdownSaveQueue();
    const write = writeMock();
    const onBlocked = vi.fn();
    kernel.dispatch(kernel.state.tr.insertText('New ', 1));
    const snap = kernel.captureSave();
    expect(snap.text).toBe('# New Title\n\nKeep me  \n\n[ref]: https://example.invalid/a\n\n\n');
    expect(kernel.reviewSave(snap).status).toBe('ok');
    // 故意篡改未改源段，模拟写出器意外重写
    const badSnap = { ...snap, text: '# New Title\n\nTAMPERED\n\n[ref]: https://example.invalid/a\n\n\n' };
    expect(kernel.reviewSave(badSnap).status).toBe('unexpected_change');
    expect(await queue.save({ kernel, write, onSaved: vi.fn(), onBlocked, reviewWrite: true, isCurrent: () => true })).toBe(true);
    expect(onBlocked).not.toHaveBeenCalled();
    expect(write.mock.calls[0]?.[0]).toBe('# New Title\n\nKeep me  \n\n[ref]: https://example.invalid/a\n\n\n');
    kernel.destroy();
  });

  it('文档被清空：序列化为空串时不强加换行', async () => {
    const kernel = new MarkdownKernel({ mode: 'wysiwyg', source: 'a\n', doc: parseMarkdown('a\n'), write: writeMarkdown });
    expect(kernel.hasTrailingNewline).toBe(true);
    kernel.dispatch(kernel.state.tr.delete(1, 2));
    expect(kernel.dirty).toBe(true);
    expect(kernel.getMarkdown()).toBe('');
    const write = vi.fn<(body: string) => Promise<{ len: number; modifiedMs: number }>>(async () => ({ len: 0, modifiedMs: 1 }));
    await new MarkdownSaveQueue().save({ kernel, write, onSaved: vi.fn(), isCurrent: () => true });
    expect(write.mock.calls[0]![0]).toBe('');
  });

  it('未编辑的干净文档：getMarkdown 原样返回初始文本，保存队列不写盘', async () => {
    const kernel = new MarkdownKernel({ mode: 'wysiwyg', source: 'one\r\n\r\ntwo\r\n', doc: parseMarkdown('one\n\ntwo'), write: writeMarkdown });
    expect(kernel.getMarkdown()).toBe('one\r\n\r\ntwo\r\n');
    const write = vi.fn(async () => ({ len: 1, modifiedMs: 1 }));
    await new MarkdownSaveQueue().save({ kernel, write, onSaved: vi.fn(), isCurrent: () => true });
    expect(write).not.toHaveBeenCalled();
  });

  it('外部重载后以重载文本为准：新内核按新文本判定末尾换行', async () => {
    const first = new MarkdownKernel({ mode: 'wysiwyg', source: 'a\n', doc: parseMarkdown('a\n'), write: writeMarkdown });
    expect(first.hasTrailingNewline).toBe(true);
    first.destroy();
    // 外部把文件改成无末尾换行的版本并重载：壳层销毁旧内核、用重载文本新建内核
    const reloaded = new MarkdownKernel({ mode: 'wysiwyg', source: 'b', doc: parseMarkdown('b'), write: writeMarkdown });
    expect(reloaded.hasTrailingNewline).toBe(false);
    reloaded.dispatch(reloaded.state.tr.insertText('A', 1));
    expect(reloaded.getMarkdown()).toBe('Ab');
  });

  it('全新草稿（空源文本）：按通用文本惯例带末尾换行', () => {
    const draft = new MarkdownKernel({ mode: 'wysiwyg', source: '', doc: parseMarkdown(''), write: writeMarkdown });
    expect(draft.hasTrailingNewline).toBe(true);
    draft.dispatch(draft.state.tr.insertText('hi', 1));
    expect(draft.getMarkdown()).toBe('hi\n');
  });
});

describe('全通道写回复核与完整 semanticOutline（T053 / T054 / T055）', () => {
  const tamperCases: Array<{ readonly name: string; readonly source: string; readonly tampered: string }> = [
    {
      name: 'mermaid_block.source 篡改',
      source: '```mermaid\ngraph LR\n  A --> B\n```',
      tampered: '```mermaid\ngraph LR\n  A --> C\n```',
    },
    {
      name: 'front_matter.raw 篡改',
      source: '---\ntitle: 原标题\n---\n\n正文',
      tampered: '---\ntitle: 被改写\n---\n\n正文',
    },
    {
      name: 'callout.type 篡改',
      source: '> [!NOTE]+ 原始标题\n> 正文',
      tampered: '> [!WARNING]+ 原始标题\n> 正文',
    },
    {
      name: 'callout.title 篡改',
      source: '> [!NOTE]+ 原始标题\n> 正文',
      tampered: '> [!NOTE]+ 篡改标题\n> 正文',
    },
    {
      name: 'callout.fold 篡改',
      source: '> [!NOTE]+ 原始标题\n> 正文',
      tampered: '> [!NOTE]- 原始标题\n> 正文',
    },
    {
      name: 'details.open 篡改',
      source: '<details open>\n<summary>详情</summary>\n\n正文\n\n</details>',
      tampered: '<details>\n<summary>详情</summary>\n\n正文\n\n</details>',
    },
    {
      name: 'table_cell / table_header.align 篡改',
      source: '| 列一 | 列二 |\n| :--- | ---: |\n| A | B |',
      tampered: '| 列一 | 列二 |\n| ---: | :--- |\n| A | B |',
    },
    {
      name: 'html_align.align 篡改',
      source: '<div align="center">\n居中内容\n</div>',
      tampered: '<div align="right">\n居中内容\n</div>',
    },
    {
      name: 'html_align.tag 篡改',
      source: '<center>\n居中内容\n</center>',
      tampered: '<div align="center">\n居中内容\n</div>',
    },
    {
      name: 'link.title 篡改',
      source: '[链接](https://example.invalid/doc "原标题")',
      tampered: '[链接](https://example.invalid/doc "改标题")',
    },
    {
      name: 'image.width / height / title 篡改',
      source: '<img src="./a.png" alt="图" title="图题" width="120" height="80">',
      tampered: '<img src="./a.png" alt="图" title="图题" width="240" height="80">',
    },
    {
      name: 'text_color.color 篡改',
      source: '<span style="color:#ff0000">红字</span>',
      tampered: '<span style="color:#00ff00">红字</span>',
    },
  ];

  it.each(tamperCases)('semanticOutline 检出 $name 并返回结构化问题码 SEMANTIC_DRIFT', ({ source, tampered }) => {
    const doc = parseMarkdown(source);
    expect(reviewMarkdownWrite({ revision: 1, candidateDoc: doc, candidateText: source }).status).toBe('ok');

    const bad = reviewMarkdownWrite({ revision: 1, candidateDoc: doc, candidateText: tampered });
    expect(bad.status).toBe('unexpected_change');
    expect(bad.reason).toBe('SEMANTIC_DRIFT');
    expect(bad.diffs[0]?.code).toBe('SEMANTIC_DRIFT');
  });

  it('unchangedSpans 位置非单调时检出 UNCHANGED_SPAN_ORDER_BROKEN', () => {
    const source = '第一段\n\n第二段\n\n第三段';
    const doc = parseMarkdown(source);
    const spans = buildSourceSpans(source, doc, 0);
    expect(spans.usable).toBe(true);
    const span2 = spans.spans[2];
    const span0 = spans.spans[0];
    expect(span2).toBeDefined();
    expect(span0).toBeDefined();
    if (!span2 || !span0) throw new Error('Expected source spans');
    const reversed = [span2, span0];
    const review = reviewMarkdownWrite({
      revision: 1,
      candidateDoc: doc,
      candidateText: source,
      unchangedSpans: reversed,
    });
    expect(review.status).toBe('unexpected_change');
    expect(review.reason).toBe('UNCHANGED_SPAN_ORDER_BROKEN');
    expect(review.diffs[0]?.code).toBe('UNCHANGED_SPAN_ORDER_BROKEN');
  });

  it('MarkdownKernel.serializeVerified() 对合法编辑零误杀，对异常写出返回结构化拦截', () => {
    const source = '> [!TIP] 标题\n> 正文\n';
    const okKernel = new MarkdownKernel({ mode: 'wysiwyg', source, doc: parseMarkdown(source), write: writeMarkdown });
    expect(okKernel.serializeVerified().review.status).toBe('ok');
    okKernel.dispatch(okKernel.state.tr.insertText('新', 2));
    expect(okKernel.serializeVerified().review.status).toBe('ok');
    okKernel.destroy();

    // 模拟损坏的写出器篡改 callout 类型（通过新建无源 span 文档强制走 write 路径）
    const brokenKernel = new MarkdownKernel({
      mode: 'wysiwyg',
      source: '',
      doc: parseMarkdown(source),
      write: () => '> [!WARNING] 标题\n> 新正文',
    });
    brokenKernel.dispatch(brokenKernel.state.tr.insertText('新', 2));
    const failed = brokenKernel.serializeVerified();
    expect(failed.review.status).toBe('unexpected_change');
    expect(failed.review.reason).toBe('SEMANTIC_DRIFT');
    expect(failed.review.diffs[0]?.code).toBe('SEMANTIC_DRIFT');
    brokenKernel.destroy();
  });
});
