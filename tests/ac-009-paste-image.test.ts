import { required } from './required';
import { describe, expect, it } from 'vitest';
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
// ── 混合文本/图片剪贴板仲裁——一次手势只一次插入）。 ──
describe('粘贴仲裁单入口单提交', () => {
    // 动作定义随 006 T070 归 action-registry；「edit.paste → edit.selectAll」的注册先后即模块内顺序。
    const pasteBody = () => shellSection(shellSource('actions/file-edit-actions'), "id: 'edit.paste'", "id: 'edit.selectAll'");
    it('edit.paste 注册体：文本与图片两条路径互斥，各路径恰一次 pasteText', () => {
        const body = pasteBody();
        // 调用恰 2 处（立即文本路径 / 图片不可用回退路径），互斥不叠加；图片成功路径 return 前不落文本。
        expect((body.match(/pasteText\(\)/g) ?? []).length).toBe(2);
        expect(body.indexOf('ingestImageBytes')).toBeGreaterThan(-1);
        expect(body.indexOf('return;', body.indexOf('ingestImageBytes'))).toBeGreaterThan(-1);
        // 图片读取失败/无图统一落回文本路径（不静默丢内容）。
        expect(body).toContain('/* 图片不可用时回退文本粘贴。 */');
      });
    it('等长替换语义：文本回退走源码编辑面的 CM 粘贴（一次插入）', () => {
        const body = pasteBody();
        // 回调参数的类型注解随 ctx 类型收窄可变，不是契约；统一 PM 面不接管 Ctrl+V（原生 paste 事件交内核仲裁），
        // 所以文本回退只剩源码编辑面这一条路径
        expect(body).toMatch(/withEdit\(\(v(?:: [\w]+)?\) => v\.cmPaste\(\)\)/);
        expect(body).not.toContain('cmPaste();\n      else');
      });
  });
