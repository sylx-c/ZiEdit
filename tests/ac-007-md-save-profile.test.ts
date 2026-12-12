// 保存配置（缓冲层）：混合行尾统一、在途修改的一致性、活动/后台编码与行尾矩阵。
// 统一 PM 面（渲染预览 / 即时渲染）的保存收口由 ac-018-save 锁（CRLF + GBK 写回、不可映射不覆写原文件）；
// 旧 CM6 IR 的 LivePreviewView 保存用例随该实现退役（006 T072）。
import { EditorState } from '@codemirror/state';
import { describe, expect, it, vi } from 'vitest';
import { serializeBufferedSave } from '../src/common/editor-buffer';
import { snapshotEditorBufferState } from '../src/common/cm-editor-buffer';
import type { EditorBuffer } from '../src/common/editor-buffer';

const ipc = vi.hoisted(() => ({ save: vi.fn() }));
vi.mock('../src/common/ipc', () => ({ textOpen: async () => ({ newline: 'lf' }), textReadAll: vi.fn(), textSave: ipc.save }));

describe('Markdown parked buffer save profile', () => {
  it.each(['lf', 'crlf', 'cr'] as const)('preserves %s on disk only', newline => {
    const doc = 'first\nNEW\nlast';
    const buffer: EditorBuffer = { state: snapshotEditorBufferState(EditorState.create({ doc })), dirty: true, scrollTop: 0, markdownNewline: newline };
    const expected = { lf: [10], crlf: [13, 10], cr: [13] }[newline];
    const bytes = [...Buffer.from('first'), ...expected, ...Buffer.from('NEW'), ...expected, ...Buffer.from('last')];
    expect([...Buffer.from(serializeBufferedSave(buffer))]).toEqual(bytes);
    expect(buffer.state.sliceDoc()).toBe(doc);
    expect(buffer.dirty).toBe(true);
  });

  it('keeps the existing fallback for buffers without a Markdown save profile', () => {
    const buffer: EditorBuffer = { state: EditorState.create({ doc: 'a\nb' }), dirty: true, scrollTop: 0 };
    expect(serializeBufferedSave(buffer)).toBe('a\nb');
  });
});
describe('混合行尾与在途修改的跨视图对照', () => {
    it('混合行尾磁盘内容装载后按主类型统一写出（活动视图与后台缓冲同规则）', () => {
        // 磁盘原文（装载前）：a\nb\r\nc\rd —— 打开后 CM 文档恒 LF，主类型 crlf（多数派 \r\n）。
        const disk = 'a\nb\r\nc\rd';
        const loaded = disk.replace(/\r\n?/g, '\n'); // 装载归一（render-input-eol 契约）
        const buffer = {
          state: snapshotEditorBufferState(EditorState.create({ doc: loaded.replace('b', 'B') })),
          dirty: true, scrollTop: 0, markdownNewline: 'crlf', markdownMixed: true,
        } as EditorBuffer; // markdownMixed 待 T026 入 EditorBuffer（见文件尾预期失败清单）
        // 活动视图保存与后台缓冲保存走同一 serializeBufferedSave：统一为 CRLF，不逐行保留混合。
        const out = serializeBufferedSave(buffer);
        expect(out).toBe('a\r\nB\r\nc\r\nd');
        expect(buffer.state.sliceDoc()).toBe('a\nB\nc\nd'); // 内存源文保持 LF
      });

    it('在途修改跨视图：同一缓冲先后经两个视图保存，序列化结果一致', () => {
        const buffer: EditorBuffer = {
          state: snapshotEditorBufferState(EditorState.create({ doc: 'x\ny\nz' })),
          dirty: true, scrollTop: 0, markdownNewline: 'cr',
        };
        const first = serializeBufferedSave(buffer);
        buffer.state = snapshotEditorBufferState(EditorState.create({ doc: buffer.state.sliceDoc() + '\nlate' }));
        const second = serializeBufferedSave(buffer);
        expect(first).toBe('x\ry\rz');
        expect(second).toBe('x\ry\rz\rlate');
        expect(second.startsWith(first)).toBe(true); // 在途追加点之后的内容按同一规则追加
      });
  });

/* 预期失败清单（实施前）：
* - 「UNMAPPABLE 后不得以 UTF-8 二次写原路径」：现行 livepreview.saveCurrent 在确认后以 UTF-8
* 覆写原路径并改绑定编码（T026 改为「另存 UTF-8 副本 / 取消」）。
* - markdownMixed 字段尚不存在于 EditorBuffer（T026 随 mixed 提示统一补齐；TS 类型报错即该信号）。
* 上述两项已在 T026 实施后转绿（2026-11-22）；以下为 T026 的 ≥20 组活动/后台编码与行尾矩阵。
*/

describe('活动/后台编码与行尾矩阵（≥20 组，字节级核对）', () => {
    const DOCS = {
      basic: 'first\nNEW\nlast',
      unicode: '中文一行\nNEW 中文\n结尾',
      edited: 'a\nB\nc',
      noTrailing: 'x\ny',
    } as const;
    const cases: Array<{ newline: string; doc: keyof typeof DOCS; mixed: boolean }> = [];
    for (const newline of ['lf', 'crlf', 'cr'] as const)
    for (const doc of Object.keys(DOCS) as Array<keyof typeof DOCS>)
    for (const mixed of [false, true]) cases.push({ newline, doc, mixed });

    it.each(cases)('parked buffer：$newline/$doc/mixed=$mixed 序列化字节唯一且按主类型', ({ newline, doc, mixed }) => {
        const text = DOCS[doc];
        const buffer = {
          state: snapshotEditorBufferState(EditorState.create({ doc: text })),
          dirty: true, scrollTop: 0, markdownNewline: newline, markdownMixed: mixed,
        } as EditorBuffer;
        const sep = { lf: '\n', crlf: '\r\n', cr: '\r' }[newline]!;
        const expected = text.split('\n').join(sep);
        expect(serializeBufferedSave(buffer)).toBe(expected);
        expect(buffer.state.sliceDoc()).toBe(text); // 内存源文恒 LF
      });

    it('不可映射内容在后台缓冲同样只按原编码序列化（副本决策归保存入口）', () => {
        const buffer = {
          state: snapshotEditorBufferState(EditorState.create({ doc: 'cost €5\n' })),
          dirty: true, scrollTop: 0, markdownNewline: 'lf', markdownMixed: false,
        } as EditorBuffer;
        expect(serializeBufferedSave(buffer)).toBe('cost €5\n'); // 序列化不吞字符；编码失败在 textSave 层上报
      });

    it('在途修改后的后台缓冲不回退到旧内容（A 完成不得代表 B）', () => {
        const state = snapshotEditorBufferState(EditorState.create({ doc: 'v1\n' }));
        const buffer = { state, dirty: true, scrollTop: 0, markdownNewline: 'crlf' } as EditorBuffer;
        const first = serializeBufferedSave(buffer);
        expect(first).toBe('v1\r\n');
        const updated = EditorState.create({ doc: state.doc.toString() + 'v2\n' });
        buffer.state = snapshotEditorBufferState(updated);
        expect(serializeBufferedSave(buffer)).toBe('v1\r\nv2\r\n');
        expect(first).toBe('v1\r\n'); // 旧序列化结果不被原地污染
      });
  });
