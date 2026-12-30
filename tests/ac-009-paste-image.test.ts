import { required } from './required';
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { clipboardImageOf, imageIngestPlan, localImageName, imageMarkdown, readImageFile } from '../src/markdown-view/imagehost';
import { shellSection, shellSource, shellSources, withOptionalCtx } from './shell-sources';

describe('Markdown clipboard image local fallback', () => {
  it('未配置图床直接本地保存；配置图床按偏好直连', () => {
    expect(imageIngestPlan({ enabled: false })).toBe('local');
    expect(imageIngestPlan({ enabled: false, pasteAction: 'local' })).toBe('local');
    expect(imageIngestPlan({ enabled: false, pasteAction: 'upload' })).toBe('local');
    expect(imageIngestPlan({ enabled: true, pasteAction: 'upload' })).toBe('upload');
  });
  it('image/* 文件 → 字节 → hash+时间戳 → 相对引用', async () => {
    const file = new File([new Uint8Array([1, 2, 3])], 'screenshot.png', { type: 'image/png' });
    const dt = { items: [{ kind: 'file', type: file.type, getAsFile: () => file }] } as unknown as DataTransfer;
    expect(clipboardImageOf(dt)).toBe(file);
    const src = await readImageFile(required(clipboardImageOf(dt)));
    const name = await localImageName(src.bytes, src.mime, 123456);
    expect(name).toBe('039058c6f2c0.png');
    expect(imageMarkdown('screenshot', name)).toBe('![screenshot](039058c6f2c0.png)');
    // 走查 M：去时间戳后同图同名去重（不再 -N 后缀）
    expect(await localImageName(src.bytes, src.mime, 123457)).toBe(name);
    expect(clipboardImageOf({ items: [{ kind: 'string', type: 'text/plain' }] } as unknown as DataTransfer)).toBeNull();
  });
  it('接线：捕获粘贴、本地选项、草稿提示与 Rust 写入', () => {
    // 壳层拆分（006 T068）：粘贴/拖放的监听留在 app.ts，入稿执行体（本地落盘、草稿提示、三选弹窗）归 image-ingest。
    const app = readFileSync(new URL('../src/shell/global-events.ts', import.meta.url), 'utf8');
    const ingest = shellSource('image-ingest');
    const paste = app.slice(app.indexOf("document.addEventListener('paste'"), app.indexOf('// 拖放：'));
    expect(paste).not.toContain('ihEnabled()');
    expect(paste).toContain('e.preventDefault()');
    expect(paste).toContain('e.stopPropagation()');
    expect(paste).toContain('}, true)');
    expect(ingest).toContain("flash($t('ih.saveMdFirst'))");
    expect(ingest).toMatch(withOptionalCtx('await imageWrite(`$' + '{dir}/$' + '{rel}`, bytesToBase64(bytes))'));
    expect(ingest).toMatch(withOptionalCtx("if (ctx.docs.ihEnabled()) mk($t('ih.upload')"));
  });
  it('严格只读的渲染预览不承接贴图/拖图入稿（US1 T017：删除「预览可追加图片」特例）', () => {
    const app = readFileSync(new URL('../src/shell/global-events.ts', import.meta.url), 'utf8');
    const ingest = shellSource('image-ingest');
    // 粘贴：非编辑器焦点时按标签级判定接管；拖放拦截同口径
    expect(app).toMatch(withOptionalCtx('editorFocused ? workbench.docs.mdEditableContext(t) : workbench.docs.mdImageIngestContext(t)'));
    expect(ingest).toContain('if (!mdImageIngestContext(t)) return false;');
    // 入稿上下文 = 可编辑的源码/即时渲染面（经 mdEditableContext：排除只读模式、要求可编辑 CM 宿主）；
    // 'md'（严格只读）不在其列——粘贴/拖图在只读预览下不得产生任何文档变更
    const body = shellSection(ingest, 'function mdImageIngestContext', 'function viewOfTab');
    expect(body).toContain('return mdEditableContext(t);');
    expect(body).not.toContain("m === 'md'");
    const editable = shellSection(ingest, 'function mdEditableContext', 'function mdImageIngestContext');
    expect(editable).toContain("m === 'edit' || m === 'wysiwyg'");
    // 源码编辑面（EditView）是壳层这条 CM 落点的唯一承载；即时渲染（PM）面的贴图/拖图由内核 onPasteImages/onDropImages 承接
    expect(editable).toMatch(withOptionalCtx('isSourceView(ctx.state.currentView)'));
    expect(editable).not.toContain('LivePreviewView');
    expect(editable).toContain('settings.readOnlyMode');
    // 「文档末尾追加」特例分支已删除（壳层任意模块都不得回漂）
    for (const src of shellSources()) {
      expect(src).not.toContain("modeOf(t) === 'md' && view");
      expect(src).not.toContain("flash($t('ih.insertedAtEnd'))");
    }
  });
});
// ── 混合文本/图片剪贴板仲裁——一次手势只一次插入（行为级验证，不依赖源码字面量）。 ──
describe('粘贴仲裁单入口单提交', () => {
    it('edit.paste 行为：图片路径与文本回退互斥，有图只调 ingestImageBytes 不重复 cmPaste，无图回退恰好一次 cmPaste', async () => {
        const { createEditSurfaceDispatch } = await import('../src/shell/actions/edit-surface-dispatch');
        const ipc = await import('../src/common/ipc');
        const cmPaste = vi.fn();
        const ingestImageBytes = vi.fn(async () => undefined);
        const tab = { path: 'E:/docs/a.md', route: 'text', language: 'Markdown', scroll: 0 };
        const editView = { cmPaste, cmCut: vi.fn(), cmCopy: vi.fn(), cmSelectAll: vi.fn(), cmUndo: vi.fn(), cmRedo: vi.fn(), canUndo: () => false, canRedo: () => false, isMarkdown: () => true };

        const tools = {
          activeInstance: () => editView,
          isEditActive: () => true,
          isTextActive: () => false,
          withEdit: (fn: (v: typeof editView) => void) => fn(editView),
        };
        const makeDispatch = () => createEditSurfaceDispatch({
          state: { activeTab: () => tab, settings: { readOnlyMode: false }, tabLock: new Set(), currentView: editView, currentMarkdown: null, modeOf: () => 'edit' },
          docs: {
            mdImageIngestContext: () => true,
            rgbaToPng: vi.fn(async () => new Uint8Array([1, 2, 3])),
            ingestImageBytes,
          },
          chrome: {
            withEdit: (fn: (v: typeof editView) => void) => fn(editView),
          },
        } as never, tools as never);

        const spy = vi.spyOn(ipc, 'clipboardReadImage');
        // 1) 剪贴板有图片：走 ingestImageBytes，不触发 cmPaste
        spy.mockResolvedValueOnce({ width: 1, height: 1, rgba_b64: 'AAAA' } as never);
        makeDispatch().paste();
        await vi.waitFor(() => expect(ingestImageBytes).toHaveBeenCalledTimes(1));
        expect(cmPaste).not.toHaveBeenCalled();

        // 2) 剪贴板无图片：回退源码编辑面恰好一次 cmPaste（无 100ms 延迟）
        spy.mockResolvedValueOnce(null);
        makeDispatch().paste();
        await vi.waitFor(() => expect(cmPaste).toHaveBeenCalledTimes(1));
        expect(ingestImageBytes).toHaveBeenCalledTimes(1);
        spy.mockRestore();
      });
  });
