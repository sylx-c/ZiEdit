// @vitest-environment jsdom
// 模式快捷键与帮助一致：Ctrl+/ 在源码与即时渲染之间互切；焦点在即时渲染面（.md-prose）里时 Ctrl+0 只做
// 段落转换，不再穿透触发全局字号重置；格式与书签按钮的悬停提示显示真实可用的快捷键。
// 另：未知编码保存确认与后端超限哨兵都显示为当前语言的人话。
// 夹具必须先于 ipc 模块导入；整份文件只启动一次壳层（重复启动会在 document 上累积全局监听）。
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { shell, settle, startShell } from './shell-behavior-harness';
import { openFile, textOpen, xlsxOpen } from '../src/common/ipc';
import type { OpenedInfo } from '../src/common/ipc';
import { dict, setLang } from '../src/common/i18n';
// 渲染面模块经动态 import 挂载：先预热模块缓存，否则首个用例要等真实的模块加载
await import('../src/markdown-view/pm/view');

const MD = 'C:\\doc.md', TXT = 'C:\\a.txt', BOOK = 'C:\\book.xlsx';
const info = (path: string): OpenedInfo => ({
  path, len: 10, modifiedMs: 100, route: 'text',
  language: path.endsWith('.md') ? 'Markdown' : path.endsWith('.xlsx') ? 'Xlsx' : null,
  readonly: false, binary: false,
} as OpenedInfo);
const TEXT_OPEN = { len: 10, encoding: { name: 'UTF-8', source: 'heuristic', verified: true }, newline: 'lf', totalLines: 1, indexReady: true };
const SENTINEL = /\b[A-Z]{3,}_[A-Z0-9_]+\b/;

function press(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}
async function settleUntil(ready: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 100 && !ready(); i++) {
    await settle();
    await new Promise<void>(resolve => setTimeout(resolve, 0)); // 模块加载等真实异步也要轮到
  }
  expect(ready(), what).toBe(true);
  await settle();
}
const closeAll = (): void => { for (let i = shell.store.tabs.length - 1; i >= 0; i--) shell.store.close(i); };
async function openMd(): Promise<void> {
  shell.cli([MD]);
  await settleUntil(() => shell.store.active()?.path === MD, '应打开 Markdown 文档');
  await settle();
  // 同一文件的形态会跨关闭保留：统一回到源码态再开始
  if (shell.getMode() !== 'edit') {
    shell.actions.run('view.mdSource');
    await settleUntil(() => shell.getMode() === 'edit', '应回到源码态');
  }
  await settle();
}
/** 即时渲染面的替身：真实面是 .md-prose 里的 contenteditable。 */
function proseRoot(): HTMLElement {
  const root = document.createElement('div');
  root.className = 'md-prose';
  const editable = document.createElement('div');
  editable.setAttribute('contenteditable', 'true');
  editable.tabIndex = 0;
  root.append(editable);
  document.body.append(root);
  return editable;
}

beforeAll(async () => {
  vi.mocked(openFile).mockImplementation(async path => info(path));
  await startShell();
});
beforeEach(() => {
  closeAll();
  vi.mocked(textOpen).mockReset();
  vi.mocked(textOpen).mockResolvedValue(TEXT_OPEN as never);
  vi.mocked(xlsxOpen).mockReset();
  shell.setSettings({ ...shell.getSettings(), readOnlyMode: false });
  shell.confirm.mockClear();
  shell.flash.mockClear();
});
afterAll(() => { closeAll(); setLang('zh-CN'); });

/** 取当前 Markdown 渲染面并按真实接口补齐只读标志（测试桥的类型只声明了 kernel 字段）。 */
function mdSurface(): { isReadOnly: boolean } {
  const surface = shell.getMarkdownSurface();
  expect(surface, '渲染面应已挂载').toBeTruthy();
  return surface as unknown as { isReadOnly: boolean };
}

describe('Ctrl+/ 源码 ⇄ 即时渲染互切', () => {
  it('源码态按 Ctrl+/ 进入即时渲染，再按回到源码；动作带快捷键', async () => {
    await openMd();
    expect(shell.actions.get('view.toggleInstant'), '互切动作应已注册').toBeTruthy();
    expect(shell.actions.get('view.toggleInstant')?.shortcut).toBe('Ctrl+/');
    expect(press(document.body, { key: '/', ctrlKey: true }).defaultPrevented, '按键应被互切动作消费').toBe(true);
    await settleUntil(() => shell.getMode() === 'wysiwyg' && !!shell.getMarkdownSurface(), '应进入即时渲染');
    expect(mdSurface().isReadOnly, '即时渲染是可编辑形态').toBe(false);
    expect(press(document.body, { key: '/', ctrlKey: true }).defaultPrevented).toBe(true);
    await settleUntil(() => shell.getMode() === 'edit', '应回到源码');
  });

  it('处于只读的渲染预览时按 Ctrl+/：切入可编辑的即时渲染（离开只读态）', async () => {
    await openMd();
    shell.actions.run('view.tabLock'); // Markdown 的「只读」= 切到渲染预览
    await settleUntil(() => shell.getMode() === 'md' && !!shell.getMarkdownSurface(), '应进入渲染预览');
    expect(mdSurface().isReadOnly).toBe(true);
    expect(press(document.body, { key: '/', ctrlKey: true }).defaultPrevented).toBe(true);
    await settleUntil(() => shell.getMode() === 'wysiwyg' && !!shell.getMarkdownSurface(), '应切入即时渲染');
    expect([shell.tabLock.has(MD), mdSurface().isReadOnly]).toEqual([false, false]);
  });

  it('全局只读开启、非 Markdown 文档或没有文档时 Ctrl+/ 不动作', async () => {
    expect(press(document.body, { key: '/', ctrlKey: true }).defaultPrevented, '没有文档').toBe(false);
    await openMd();
    shell.setSettings({ ...shell.getSettings(), readOnlyMode: true });
    expect(press(document.body, { key: '/', ctrlKey: true }).defaultPrevented, '全局只读').toBe(false);
    expect(shell.getMode()).toBe('edit');
    shell.setSettings({ ...shell.getSettings(), readOnlyMode: false });
    shell.cli([TXT]);
    await settleUntil(() => shell.store.active()?.path === TXT, '应打开文本');
    expect(press(document.body, { key: '/', ctrlKey: true }).defaultPrevented, '非 Markdown').toBe(false);
    expect(shell.getMode()).toBe('edit');
  });
});

describe('Ctrl+0 的作用边界', () => {
  it('焦点在即时渲染面里：Ctrl+0 不再触发全局字号重置', async () => {
    await openMd();
    shell.actions.run('view.mdWysiwyg');
    await settleUntil(() => shell.getMode() === 'wysiwyg' && !!shell.getMarkdownSurface(), '应进入即时渲染');
    const run = vi.spyOn(shell.actions, 'run');
    const editable = proseRoot();
    editable.focus();
    const event = press(editable, { key: '0', ctrlKey: true });
    expect(run).not.toHaveBeenCalledWith('view.zoomReset');
    expect(event.defaultPrevented, '按键应被壳层消费（即时渲染面自己处理段落转换）').toBe(true);
    run.mockRestore();
    editable.remove();
  });

  it('焦点在源码编辑器或工作台：Ctrl+0 照常重置字号', async () => {
    await openMd();
    const run = vi.spyOn(shell.actions, 'run');
    expect(press(document.body, { key: '0', ctrlKey: true }).defaultPrevented).toBe(true);
    expect(run).toHaveBeenCalledWith('view.zoomReset');
    const editor = document.createElement('div');
    editor.className = 'cm-editor';
    const content = document.createElement('div');
    content.className = 'cm-content';
    content.setAttribute('contenteditable', 'true');
    content.tabIndex = 0;
    editor.append(content);
    document.body.append(editor);
    content.focus();
    run.mockClear();
    press(content, { key: '0', ctrlKey: true });
    expect(run).toHaveBeenCalledWith('view.zoomReset');
    run.mockRestore();
    editor.remove();
  });
});

describe('快捷键提示与实际按键一致', () => {
  it('格式按钮与「下一个书签」的快捷键定义真实可用，悬停提示只保留标签与原因；没有按键的「上一个书签」不编造', async () => {
    await openMd(); // 这里打开可编辑的 Markdown 让动作可用
    const hint = (id: string): string => shell.actions.title(id);
    expect(shell.actions.get('tbmd.bold')?.shortcut).toBe('Ctrl+B');
    expect(shell.actions.get('tbmd.italic')?.shortcut).toBe('Ctrl+I');
    expect(shell.actions.get('tbmd.link')?.shortcut).toBe('Ctrl+K');
    expect(shell.actions.get('tbmd.inlineCode')?.shortcut).toBe('Ctrl+Shift+K');
    expect(shell.actions.get('nav.nextBookmark')?.shortcut).toBe('F2');
    expect(shell.actions.get('nav.prevBookmark')?.shortcut).toBeUndefined();
    expect(hint('tbmd.bold')).not.toContain('Ctrl+B');
    expect(hint('nav.nextBookmark')).not.toContain('F2');
    // 帮助里记载的互切快捷键在动作表里真的存在
    expect(dict('zh-CN')['help.b.md']).toContain('Ctrl+/');
    expect(shell.actions.get('view.toggleInstant')?.shortcut).toBe('Ctrl+/');
  });
});

describe('提示文案走词典', () => {
  it('保存时无法确定原编码的确认文案有中英文（业务模块里不再手写中文问句）', () => {
    expect(dict('zh-CN')['save.unknownEncodingAsk']).toMatch(/[一-鿿]/);
    expect(dict('en-US')['save.unknownEncodingAsk']).not.toMatch(/[一-鿿]/);
    expect(dict('en-US')['save.unknownEncoding']).not.toMatch(/[一-鿿]/);
  });

  it('打开超限的工作簿：提示是人话，大写哨兵不露出', async () => {
    vi.mocked(xlsxOpen).mockRejectedValue('OOXML_ZIP_BOMB_LIMIT:total:512MiB');
    shell.cli([BOOK]);
    await settleUntil(() => shell.flash.mock.calls.length > 0, '应给出提示');
    const shown = shell.flash.mock.calls.map(call => String(call[0])).join('\n');
    expect(shown).toContain(dict('zh-CN')['backend.ooxmlZipBomb']!);
    expect(shown).not.toMatch(SENTINEL);
  });
});

describe('格式组合键只属于编辑面', () => {
  it('焦点在普通输入框里时 Ctrl+B / I / K / Shift+K 不派发给编辑器——修前会按编辑器里的旧选区开链接弹窗、加粗', async () => {
    await openMd();
    const field = document.createElement('input');
    field.className = 'probe-filter';
    document.getElementById('sidebar')!.append(field);
    field.focus();
    const run = vi.spyOn(shell.actions, 'run');
    try {
      // 对照组：动作本身可用，提示里的快捷键就是这四个组合键
      expect(shell.actions.availability('tbmd.link').enabled).toBe(true);
      for (const init of [{ key: 'b', ctrlKey: true }, { key: 'i', ctrlKey: true }, { key: 'k', ctrlKey: true }, { key: 'K', ctrlKey: true, shiftKey: true }]) {
        const event = press(field, init);
        expect(event.defaultPrevented, `Ctrl+${init.key} 焦点在输入框：不派发`).toBe(false);
      }
      expect(run.mock.calls.map(call => call[0]).filter(id => String(id).startsWith('tbmd.'))).toEqual([]);
      expect(document.querySelector('.ov-mask'), '不弹链接对话框').toBeNull();
    } finally {
      field.remove();
      run.mockRestore();
    }
  });
});
