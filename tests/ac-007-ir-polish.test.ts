// @vitest-environment jsdom
// 007-AC Markdown 深治回归锁（P2，规则 1/2/16/20 v2.0 + 001 规则 28 v2.1）——US8 退役旧渲染管线后的迁移版：
//   形态正名（源码 / 渲染预览 / 即时渲染；分屏已退役，词条不得回潮）；
//   引擎契约（统一 PM 面：旧 IR / 静态预览 / 分屏文件不存在，PM 分块只依赖本地模块与 prosemirror / markdown-it）；
//   代码语言表（CM 语言包 + 随包 highlight.js Worker）；
//   弹层定位单一实现（顶部锚点向下弹——修「标题 ▾ 只显示 H3/H4」）；
//   新建文件格式下拉（dlgPromptWithFormat 返回 {name, format}——修「选 markdown 不进 markdown」）。
import { required } from './required';
import { readGlobalStyles } from './styles-source';
import { describe, expect, it, vi } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CODE_LANGUAGES } from '../src/markdown-view/pm/nodeviews/code';
import { placePopup, placeSubmenu } from '../src/common/popup';
import { dlgPromptWithFormat } from '../src/shell/dialogs-forms';
import { dict } from '../src/common/i18n';
import { shellSection, shellSource } from './shell-sources';

function mockOffset(el: HTMLElement, top: number, height: number): void {
  Object.defineProperty(el, 'offsetTop', { get: () => top, configurable: true });
  Object.defineProperty(el, 'offsetHeight', { get: () => height, configurable: true });
  Object.defineProperty(el, 'offsetWidth', { get: () => 180, configurable: true });
}

describe('007 AC：形态正名（规则 1 v2.0；统一 PM 面）', () => {
  it('统一 PM 面 H5/H6 字号递减，保留明确字重和 H6 弱化色；旧 IR / 静态预览 / 分屏的样式规则已随管线退役', () => {
    const css = readFileSync(resolve(__dirname, '../src/markdown-view/pm/styles.css'), 'utf8');
    const size = (level: number): number => parseFloat(required(required(new RegExp(`\\.md-prose h${level}\\{font-size:([\\d.]+)em`).exec(css))[1]));
    expect(size(5)).toBeGreaterThan(size(6));
    expect(css).toMatch(/\.md-prose h6\{font-size:[\d.]+em;color:var\(--muted\)\}/);
    expect(css).toMatch(/\.md-prose :is\(h1,h2,h3,h4,h5,h6\)\{font-weight:600/);
    const shell = readGlobalStyles();
    for (const gone of ['.md-ir', '.md-preview', '.md-col', '.md-split', '.mdir-']) expect(shell).not.toContain(gone);
    // hljs 着色类改挂统一 PM 面与源码编辑面（旧规则只认 .md-ir / .md-preview）
    expect(shell).toContain(':is(.md-prose,.cm-content) .hljs-keyword');
  });
  it('格式钮按 Markdown/只读状态判决，不依赖异步挂载视图实例', () => {
    // 动作定义随 006 T070 归 action-registry；「canFormatMarkdown → formatMarkdown」的模块内顺序保持。
    const actions = shellSource('actions/toolbar-actions');
    const predicate = shellSection(actions, 'const canFormatMarkdown =', 'const formatMarkdown =');
    // 010：判决读活动描述——Markdown 面在场、编辑提供者允许改写、中段列出格式组三者同时成立；
    // 不再直接认视图实例（渲染预览由提供者声明只读，挂载中由中段缺省为不可用）
    expect(predicate).toContain('isMdActive()');
    expect(predicate).toContain('editEnabled()');
    expect(predicate).toContain("contextAvailability('tbmd.headings').enabled");
    expect(actions).toContain('tint, enabled: canFormatMarkdown');
    expect(actions).toContain('enabled: canFormatMarkdown,');
  });
  it('zh/en 两字典不再有分屏词条（分屏已退役，US1 T021；006 按新需求替换旧「三形态同名」锁）', () => {
    for (const lang of ['zh-CN', 'en-US'] as const) {
      const d = dict(lang);
      for (const [key, value] of Object.entries(d)) {
        // 排除大文件拆分工具（textJob.split*），仍严禁分屏词条回潮。
        expect(/split/i.test(key) && !key.startsWith('textJob.'), key).toBe(false);
        expect(/分屏|split preview/i.test(value), key).toBe(false);
      }
      expect(d['act.mdSource']).toBeTruthy();
      expect(d['act.mdPreview']).toBeTruthy();
      expect(d['act.mdWysiwyg']).toBeTruthy();
    }
  });
});

describe('007 AC：渲染单源与语言表（规则 16/2 v2.0；统一 PM 面）', () => {
  it('代码语言：CM 语言包与加载器键一一对应且无重复；其余语言由随包 highlight.js Worker 着色（语法齐全由 ac-007-code-language 锁）', () => {
    expect(CODE_LANGUAGES.length).toBeGreaterThanOrEqual(14);
    expect(new Set(CODE_LANGUAGES).size).toBe(CODE_LANGUAGES.length);
    for (const must of ['JavaScript', 'TypeScript', 'Python', 'Rust', 'JSON', 'YAML', 'SQL', 'Markdown']) expect(CODE_LANGUAGES).toContain(must);
    const code = readFileSync(resolve(__dirname, '../src/markdown-view/pm/nodeviews/code-cm.ts'), 'utf8');
    for (const language of CODE_LANGUAGES) {
      const escaped = language.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      expect(code, language).toMatch(new RegExp(`^  (?:'${escaped}'|${escaped}):`, 'm'));
    }
    expect(code).toContain('export function workerLanguageExtensions(language: string): Extension');
  });

  it('引擎契约：统一 PM 面由视图路由分块懒加载；旧 IR / 静态预览 / 分屏 / 文档 Worker 已删除；PM 目录的动态依赖只来自本地模块、CodeMirror 语言包与 prosemirror', () => {
    for (const gone of ['livepreview.ts', 'preview.ts', 'static-html.ts', 'blockcache.ts', 'document-worker.ts', 'document-client.ts', 'headings.ts', 'md.ts', 'md-view-plugin.ts', 'projector.ts', 'wysiwyg.ts', 'headings-worker.ts']) {
      expect(existsSync(resolve(__dirname, '../src/markdown-view', gone)), gone).toBe(false);
    }
    const dir = resolve(__dirname, '../src/markdown-view/pm');
    const specs: string[] = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.ts') || name.endsWith('.test.ts')) continue;
      for (const [, spec] of readFileSync(resolve(dir, name), 'utf8').matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.push(spec);
    }
    for (const name of readdirSync(resolve(dir, 'nodeviews'))) {
      if (!name.endsWith('.ts') || name.endsWith('.test.ts')) continue;
      for (const [, spec] of readFileSync(resolve(dir, 'nodeviews', name), 'utf8').matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.push(spec);
    }
    expect(specs.length).toBeGreaterThan(0);
    for (const spec of specs) expect(spec).toMatch(/^(?:\.\.?\/|@codemirror\/lang-|prosemirror-)/);
    const router = shellSource('adapters/text-markdown-adapters');
    expect(router).toContain("const pmViewPromise = import('../../markdown-view/pm/view')");
    expect(router).toContain("await Promise.all([pmViewPromise, encodingPromise, sourceTextPromise])");
  });
});

describe('001/007 AC：弹层定位单一实现（placePopup）', () => {
  it('右下角子菜单向左并上移，所有命令留在视口内', () => {
    const anchor = document.createElement('div');
    anchor.getBoundingClientRect = () => ({ left: window.innerWidth - 140, right: window.innerWidth - 20,
      top: window.innerHeight - 50, bottom: window.innerHeight - 22 } as DOMRect);
    const sub = document.createElement('div');
    mockOffset(sub, 0, 318);
    placeSubmenu(anchor, sub);
    const left = parseInt(sub.style.left, 10), top = parseInt(sub.style.top, 10);
    expect(left).toBeLessThan(anchor.getBoundingClientRect().left);
    expect(left + sub.offsetWidth).toBeLessThanOrEqual(window.innerWidth - 4);
    expect(top + sub.offsetHeight).toBeLessThanOrEqual(window.innerHeight - 4);
    expect(top).toBeGreaterThanOrEqual(4);
    expect(sub.style.overflowY).toBe('auto');
  });
  it('顶部锚点（下方空间大）向下弹；底部锚点（上方空间大）向上弹——修「标题 ▾ 被顶出视口只显 H3/H4」', () => {
    // 顶部工具栏锚点：rect.top=90/bottom=120，菜单高 140 → 向下弹 top=122
    const anchor = document.createElement('button');
    Object.defineProperty(anchor, 'getBoundingClientRect', {
      value: () => ({ top: 90, bottom: 120, left: 200, right: 260, width: 60, height: 30, x: 200, y: 90, toJSON: () => ({}) }),
      configurable: true,
    });
    const m = document.createElement('div');
    mockOffset(m, 0, 140);
    m.style.position = 'fixed';
    document.body.append(anchor, m);
    placePopup(anchor, m);
    expect(m.style.top).toBe('122px'); // 120 + gap 2
    expect(m.style.bottom).toBe('');

    // 底部状态栏锚点：rect.top=900（视口 960）→ 上方空间 900 远大于下方 36 → 向上弹
    const anchor2 = document.createElement('div');
    Object.defineProperty(anchor2, 'getBoundingClientRect', {
      value: () => ({ top: 900, bottom: 930, left: 200, right: 260, width: 60, height: 30, x: 200, y: 900, toJSON: () => ({}) }),
      configurable: true,
    });
    placePopup(anchor2, m);
    expect(m.style.top).toBe(`${900 - 140 - 2}px`);
  });

  it('水平双侧钳制（右缘越界钳回）', () => {
    const anchor = document.createElement('button');
    Object.defineProperty(anchor, 'getBoundingClientRect', {
      value: () => ({ top: 90, bottom: 120, left: 1900, right: 1960, width: 60, height: 30, x: 1900, y: 90, toJSON: () => ({}) }),
      configurable: true,
    });
    const m = document.createElement('div');
    mockOffset(m, 0, 140);
    document.body.append(anchor, m);
    Object.defineProperty(window, 'innerWidth', { value: 1920, configurable: true, writable: true });
    Object.defineProperty(window, 'innerHeight', { value: 960, configurable: true, writable: true });
    placePopup(anchor, m);
    expect(parseInt(m.style.left, 10)).toBeLessThanOrEqual(1920 - 180 - 4 + 1);
  });
});

describe('001 AC：新建文件格式下拉（规则 28 v2.1）', () => {
  it('dlgPromptWithFormat：确定返回 {name, format}，取消返回 null', async () => {
    const p = dlgPromptWithFormat('新建文件', [
      { id: 'txt', label: '纯文本' },
      { id: 'md', label: 'Markdown' },
    ], 'md');
    await vi.waitFor(() => expect(document.activeElement).toBe(document.querySelector('.ov-mask .dlg-input:not(select)')));
    const input = required(document.querySelector('.ov-mask .dlg-input:not(select)')) as HTMLInputElement;
    const sel = document.querySelector('.ov-mask select') as HTMLSelectElement;
    input.value = '笔记';
    sel.value = 'md';
    const ok = document.querySelector('.ov-mask .dlg-btn.primary') as HTMLButtonElement;
    ok.click();
    const r = await p;
    expect(r).toEqual({ name: '笔记', format: 'md' });
    // 取消路径（调用方用 .then 链接返回值：取消必须落成 null，不能悬着）
    for (const cancel of [() => (document.querySelector('.ov-mask .dlg-btn:not(.primary)') as HTMLButtonElement).click(),
      () => required(document.querySelector('.ov-mask .dlg-input:not(select)')).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))]) {
      const again = dlgPromptWithFormat('新建文件', [{ id: 'md', label: 'Markdown' }], 'md');
      await vi.waitFor(() => expect(document.activeElement).toBe(document.querySelector('.ov-mask .dlg-input:not(select)')));
      cancel();
      await expect(again).resolves.toBeNull();
      expect(document.querySelector('.ov-mask')).toBeNull();
    }
  });
});
