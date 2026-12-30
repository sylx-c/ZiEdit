// @vitest-environment jsdom
import { EditorState, type StateEffect, type TransactionSpec } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EDIT_LIMIT } from '../src/common/mode';
import { trackImageTarget } from '../src/markdown-view/imagehost';
import { openTextJobDialog } from '../src/shell/dialogs-forms';
import { EditView } from '../src/text-view/edit';
import { TextView } from '../src/text-view/view';
import { required } from './required';

const ipcMocks = vi.hoisted(() => ({
  textOpen: vi.fn(),
  textReadAll: vi.fn(),
  textSave: vi.fn(),
  textLines: vi.fn(),
  onTextIndex: vi.fn(),
  textJobStart: vi.fn(),
  textJobResult: vi.fn(),
  textJobCancel: vi.fn(),
  revealInDir: vi.fn(),
  dialogOpen: vi.fn(),
  dialogSave: vi.fn(),
}));

vi.mock('../src/common/ipc', () => ({
  textOpen: (...args: unknown[]) => ipcMocks.textOpen(...args),
  textReadAll: (...args: unknown[]) => ipcMocks.textReadAll(...args),
  textSave: (...args: unknown[]) => ipcMocks.textSave(...args),
  textLines: (...args: unknown[]) => ipcMocks.textLines(...args),
  onTextIndex: (...args: unknown[]) => ipcMocks.onTextIndex(...args),
  textJobStart: (...args: unknown[]) => ipcMocks.textJobStart(...args),
  textJobResult: (...args: unknown[]) => ipcMocks.textJobResult(...args),
  textJobCancel: (...args: unknown[]) => ipcMocks.textJobCancel(...args),
  revealInDir: (...args: unknown[]) => ipcMocks.revealInDir(...args),
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: (...args: unknown[]) => ipcMocks.dialogOpen(...args),
  save: (...args: unknown[]) => ipcMocks.dialogSave(...args),
}));

ipcMocks.textOpen.mockImplementation(async () => ({
  newline: 'lf',
  mixed: false,
  len: 1024,
  encoding: { name: 'UTF-8', source: 'auto' },
  indexReady: true,
  totalLines: 10,
}));
ipcMocks.textReadAll.mockResolvedValue('');
ipcMocks.textSave.mockResolvedValue(undefined);
ipcMocks.textLines.mockImplementation(async (_path: string, from: number, to: number) =>
  Array.from({ length: Math.max(0, to - from + 1) }, (_, idx) => ({ no: from + idx, text: `line ${from + idx}` })),
);
ipcMocks.onTextIndex.mockResolvedValue(() => {});
ipcMocks.revealInDir.mockResolvedValue(null);

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  ipcMocks.textOpen.mockReset();
  ipcMocks.textOpen.mockImplementation(async () => ({
    newline: 'lf',
    mixed: false,
    len: 1024,
    encoding: { name: 'UTF-8', source: 'auto' },
    indexReady: true,
    totalLines: 10,
  }));
  ipcMocks.textLines.mockReset();
  ipcMocks.textLines.mockImplementation(async (_path: string, from: number, to: number) =>
    Array.from({ length: Math.max(0, to - from + 1) }, (_, idx) => ({ no: from + idx, text: `line ${from + idx}` })),
  );
  ipcMocks.onTextIndex.mockReset();
  ipcMocks.onTextIndex.mockResolvedValue(() => {});
  ipcMocks.textJobStart.mockReset();
  ipcMocks.textJobResult.mockReset();
  ipcMocks.textJobCancel.mockReset();
  ipcMocks.revealInDir.mockReset();
  ipcMocks.revealInDir.mockResolvedValue(null);
  ipcMocks.dialogOpen.mockReset();
  ipcMocks.dialogSave.mockReset();
});

Range.prototype.getClientRects = () => [] as unknown as DOMRectList;

async function editor() {
  let ready!: () => void;
  const gate = new Promise<void>(resolve => { ready = resolve; });
  const v = new EditView(document.createElement('div'), {
    path: 'audit.txt', language: null, encoding: 'UTF-8',
    initialDoc: Array.from({ length: 50 }, (_, n) => `line ${n + 1}`).join('\n'),
    onStatus: () => {}, onSaveAsNeeded: () => {}, onSaved: () => {}, onReady: ready,
  });
  await gate;
  return { v, line: () => v.view.state.doc.lineAt(v.view.state.selection.main.head).number };
}

describe('002 编辑面导航回归', () => {
  it('草稿同步就绪时直接收到可用实例，不依赖构造赋值后的闭包', () => {
    let received: EditView | undefined;
    const v = new EditView(document.createElement('div'), {
      path: null, initialDoc: '草稿', language: null, encoding: 'UTF-8',
      onStatus: () => {}, onSaveAsNeeded: () => {}, onSaved: () => {},
      onReady: view => { received = view; view.goToLine(1); },
    });
    expect(received).toBe(v);
    expect(received?.view.state.doc.toString()).toBe('草稿');
    v.destroy();
  });
  it('销毁后复用宿主不会触发旧右键和滚轮监听', async () => {
    const host = document.createElement('div');
    const menu = vi.fn();
    const font = vi.fn();
    let ready!: () => void;
    const gate = new Promise<void>(resolve => { ready = resolve; });
    const view = new EditView(host, {
      path: 'old.txt', initialDoc: 'old', language: null, encoding: 'UTF-8',
      onStatus: () => {}, onSaveAsNeeded: () => {}, onSaved: () => {}, onReady: ready,
      onContextMenu: menu, onFontSize: font,
    });
    await gate;
    view.view.dom.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    expect(menu).toHaveBeenCalledTimes(1);
    view.destroy();
    host.replaceChildren(document.createElement('div'));
    required(host.firstElementChild).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    required(host.firstElementChild).dispatchEvent(new WheelEvent('wheel', { bubbles: true, ctrlKey: true, deltaY: 100 }));
    expect(menu).toHaveBeenCalledTimes(1);
    expect(font).not.toHaveBeenCalled();
  });
  it('跳行前后退、编辑位置映射和分支历史', async () => {
    const { v, line } = await editor();
    v.goToLine(10);
    v.goToLine(40);
    v.historyBack();
    expect(line()).toBe(10);
    v.view.dispatch({ changes: { from: 0, insert: 'new\n' } });
    v.historyForward();
    expect(line()).toBe(41);
    v.historyBack();
    v.goToLine(20);
    v.historyForward();
    expect(line()).toBe(20);
    v.historyBack();
    expect(line()).toBe(11);
    v.destroy();
  });
  it('恢复阅读位置的跳行（align=top）用「对齐视口顶」的滚动效果，光标落点不变；默认跳行仍是滚入视口', async () => {
    // 2026-11-24 原生门禁 md-navigation 实测：预览 → 源码时阅读位置漂了约一屏（第 561 行 → 第 522 行）——
    // 默认的 scrollIntoView 是最小滚动，向下远跳时目标行停在视口底。jsdom 没有布局，这里核对派发出的事务规格。
    const { v, line } = await editor();
    const specs: TransactionSpec[] = [];
    const dispatch = v.view.dispatch.bind(v.view);
    // 记录派发规格：替身与原 dispatch 同签名（含重载），只在原调用之外留存首个规格
    v.view.dispatch = ((...args: Parameters<typeof dispatch>) => { specs.push(args[0] as TransactionSpec); dispatch(...args); }) as typeof v.view.dispatch;
    v.goToLine(12);
    v.goToLine(20, 'top');
    expect(line()).toBe(20);
    expect(required(specs[0]).scrollIntoView).toBe(true);
    const top = required(specs[1]);
    expect(top.scrollIntoView).toBeUndefined();
    expect(top.selection).toMatchObject({ anchor: v.view.state.doc.line(20).from });
    const reference = EditorView.scrollIntoView(0, { y: 'start', yMargin: 0 });
    const effects = (Array.isArray(top.effects) ? top.effects : [top.effects]) as StateEffect<never>[];
    // StateEffect 实例的效果类型标识（type）在公开类型声明里不可见，但运行时存在：in 收窄后读取，只比较标识同一性
    const typeIdOf = (effect: object): unknown => ('type' in effect ? effect.type : undefined);
    const effect = required(effects.find(item => typeIdOf(item) === typeIdOf(reference)));
    expect(effect).toBeTruthy();
    // 除目标位置（range）外，滚动模式与边距须与「对齐视口顶、不留边距」一致
    const strip = (value: unknown): string => {
      if (typeof value !== 'object' || value === null) return String(value); // 非对象读数原样比较（实际值恒为对象）
      return JSON.stringify(Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'range')));
    };
    expect(strip(effect.value)).toBe(strip(reference.value));
    v.destroy();
  });
});

describe('009 异步图片目标', () => {
  it('上传期间前部输入后仍替换原引用，目标被改写则失效', () => {
    const view = new EditorView({ state: EditorState.create({ doc: 'abc image.png xyz' }) });
    const target = trackImageTarget(view, 4, 13);
    view.dispatch({ changes: { from: 0, insert: 'prefix ' } });
    expect(target.range()).toEqual({ from: 11, to: 20 });
    view.dispatch({ changes: { from: 12, to: 13, insert: 'Q' } });
    expect(target.range()).toBeNull();
    target.dispose();
    view.destroy();
  });
  it('切换文档销毁视图后不能回填，空插入点随继续输入向后映射', () => {
    const view = new EditorView({ state: EditorState.create({ doc: 'abc' }) });
    const target = trackImageTarget(view, 3);
    view.dispatch({ changes: { from: 3, insert: 'def' } });
    expect(target.range()).toEqual({ from: 6, to: 6 });
    view.destroy();
    expect(target.range()).toBeNull();
    target.dispose();
  });
});

describe('Markdown 源码 Ctrl+/ 让给形态切换', () => {
  async function mount(language: string, onToggleInstant: () => void): Promise<EditView> {
    const host = document.createElement('div');
    document.body.append(host);
    const { promise, resolve } = Promise.withResolvers<void>();
    const v = new EditView(host, {
      path: 'C:\\doc.md', language: null, encoding: 'UTF-8', initialDoc: 'alpha',
      onStatus: () => {}, onSaveAsNeeded: () => {}, onSaved: () => {}, onReady: () => resolve(), onToggleInstant,
    });
    await promise;
    v.setLanguage(language); // 壳层在构造后设置语言（见 view-router 的 ev.setLanguage）
    return v;
  }
  const pressCtrlSlash = (v: EditView): void => {
    v.view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: '/', code: 'Slash', ctrlKey: true, bubbles: true, cancelable: true }));
  };
  it('Markdown：Ctrl+/ 走形态切换，不把行改成注释', async () => {
    const toggle = vi.fn();
    const v = await mount('Markdown', toggle);
    pressCtrlSlash(v);
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(v.view.state.doc.toString()).toBe('alpha');
    v.destroy();
  });
  it('其它语言：Ctrl+/ 仍是注释切换（不调用形态切换）', async () => {
    const toggle = vi.fn();
    const v = await mount('TypeScript', toggle);
    // 注释切换由语言包提供 commentTokens：等它就位再按键（loadLangExt 异步挂载）
    await vi.waitFor(() => expect(v.view.state.languageDataAt('commentTokens', 0).length).toBeGreaterThan(0));
    pressCtrlSlash(v);
    expect(toggle).not.toHaveBeenCalled();
    expect(v.view.state.doc.toString()).toBe('// alpha');
    v.destroy();
  });
});

describe('US8 大文件只读顶部提取/拆分直达与图形化任务对话框', () => {
  it('超过 10 MiB 的流式 TextView 渲染常驻辅助条，点击按钮带入当前路径触发回调与自定义事件', async () => {
    ipcMocks.textOpen.mockResolvedValue({
      newline: 'lf',
      mixed: false,
      len: EDIT_LIMIT + 2 * 1024 * 1024,
      encoding: { name: 'UTF-8', source: 'auto' },
      indexReady: true,
      totalLines: 5000,
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const onOpenTextJob = vi.fn();
    const tv = new TextView(host, 'D:\\logs\\huge.log', {
      onStatus: () => {},
      onScrollPersist: () => {},
      restoreScroll: 0,
      onOpenTextJob,
    });
    await tv.mount();

    const bar = host.querySelector<HTMLDivElement>('.tv-large-bar');
    const btn = host.querySelector<HTMLButtonElement>('.tv-large-job-btn');
    expect(bar).not.toBeNull();
    expect(bar?.hidden).toBe(false);
    expect(btn).not.toBeNull();
    btn?.click();
    expect(onOpenTextJob).toHaveBeenCalledWith('D:\\logs\\huge.log');

    tv.adoptPath('D:\\logs\\renamed-huge.log');
    btn?.click();
    expect(onOpenTextJob).toHaveBeenLastCalledWith('D:\\logs\\renamed-huge.log');
    tv.destroy();

    // 未提供回调时派发自定义事件兜底
    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const events: string[] = [];
    host2.addEventListener('ziedit:open-text-job', ev => {
      const detail = (ev as CustomEvent<{ path: string }>).detail;
      events.push(detail.path);
    });
    const tv2 = new TextView(host2, 'D:\\logs\\fallback.log', {
      onStatus: () => {},
      onScrollPersist: () => {},
      restoreScroll: 0,
    });
    await tv2.mount();
    host2.querySelector<HTMLButtonElement>('.tv-large-job-btn')?.click();
    expect(events).toEqual(['D:\\logs\\fallback.log']);
    tv2.destroy();
  });

  it('未超过 10 MiB 的流式 TextView 隐藏大文件辅助条', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const tv = new TextView(host, 'D:\\logs\\small.log', {
      onStatus: () => {},
      onScrollPersist: () => {},
      restoreScroll: 0,
    });
    await tv.mount();
    expect(host.querySelector<HTMLDivElement>('.tv-large-bar')?.hidden).toBe(true);
    tv.destroy();
  });

  it('openTextJobDialog 支持预填源路径、图形化浏览按钮与点击产出分片直接打开或定位文件夹', async () => {
    const onOpenOutputFile = vi.fn();
    const mask = openTextJobDialog({
      initialSourcePath: 'D:\\logs\\huge.log',
      onOpenOutputFile,
    });

    const sourceInput = mask.querySelector<HTMLInputElement>('.textjob-browse-source')?.previousElementSibling as HTMLInputElement | null;
    const outputInput = mask.querySelector<HTMLInputElement>('.textjob-browse-output')?.previousElementSibling as HTMLInputElement | null;
    expect(sourceInput?.value).toBe('D:\\logs\\huge.log');

    // 浏览源文件
    ipcMocks.dialogOpen.mockResolvedValueOnce('D:\\logs\\picked.log');
    mask.querySelector<HTMLButtonElement>('.textjob-browse-source')?.click();
    await vi.waitFor(() => expect(sourceInput?.value).toBe('D:\\logs\\picked.log'));
    expect(ipcMocks.dialogOpen).toHaveBeenCalledWith(expect.objectContaining({ multiple: false, directory: false }));

    // extract 模式下浏览输出文件走 save
    ipcMocks.dialogSave.mockResolvedValueOnce('D:\\out\\extract.log');
    mask.querySelector<HTMLButtonElement>('.textjob-browse-output')?.click();
    await vi.waitFor(() => expect(outputInput?.value).toBe('D:\\out\\extract.log'));
    expect(ipcMocks.dialogSave).toHaveBeenCalledTimes(1);

    // split 模式下浏览输出目录走 open(directory: true)
    const kindSel = mask.querySelector<HTMLSelectElement>('select');
    if (kindSel) {
      kindSel.value = 'split';
      kindSel.dispatchEvent(new Event('change'));
    }
    ipcMocks.dialogOpen.mockResolvedValueOnce('D:\\out\\parts');
    mask.querySelector<HTMLButtonElement>('.textjob-browse-output')?.click();
    await vi.waitFor(() => expect(outputInput?.value).toBe('D:\\out\\parts'));
    expect(ipcMocks.dialogOpen).toHaveBeenLastCalledWith(expect.objectContaining({ directory: true, multiple: false }));

    // merge 模式下添加分片走 open(multiple: true)
    if (kindSel) {
      kindSel.value = 'merge';
      kindSel.dispatchEvent(new Event('change'));
    }
    ipcMocks.dialogOpen.mockResolvedValueOnce(['D:\\out\\part1.log', 'D:\\out\\part2.log']);
    mask.querySelector<HTMLButtonElement>('.textjob-browse-parts')?.click();
    const partsTextarea = mask.querySelector<HTMLTextAreaElement>('textarea');
    await vi.waitFor(() => expect(partsTextarea?.value).toBe('D:\\out\\part1.log\nD:\\out\\part2.log'));
    expect(ipcMocks.dialogOpen).toHaveBeenLastCalledWith(expect.objectContaining({ multiple: true, directory: false }));

    // 切回 split 执行任务并验证点击产出项打开标签 & 文件夹定位
    if (kindSel) {
      kindSel.value = 'split';
      kindSel.dispatchEvent(new Event('change'));
    }
    if (outputInput) outputInput.value = 'D:\\out\\parts';
    ipcMocks.textJobStart.mockResolvedValueOnce({ jobId: 'job-1' });
    ipcMocks.textJobResult.mockResolvedValue({
      jobId: 'job-1',
      kind: 'split',
      state: 'completed',
      phase: 'done',
      bytesRead: '2048',
      totalBytes: '2048',
      linesProcessed: 100,
      itemsDone: 2,
      outputs: [
        { index: 1, path: 'D:\\out\\parts\\part-001.log', fileName: 'part-001.log', startByte: '0', endByte: '1024', lines: 50, bytes: '1024', sha256: 'abcdef1234567890', status: 'ok' },
        { index: 2, path: 'D:\\out\\parts\\part-002.log', fileName: 'part-002.log', startByte: '1024', endByte: '2048', lines: 50, bytes: '1024', sha256: '123456abcdef7890', status: 'ok' },
      ],
      skipped: [],
    });

    mask.querySelector<HTMLButtonElement>('.dlg-btn.primary')?.click();
    await vi.waitFor(() => expect(mask.querySelectorAll('.textjob-output-open').length).toBe(2));

    mask.querySelector<HTMLButtonElement>('.textjob-output-open')?.click();
    expect(onOpenOutputFile).toHaveBeenCalledWith('D:\\out\\parts\\part-001.log');

    mask.querySelector<HTMLButtonElement>('.textjob-output-reveal')?.click();
    expect(ipcMocks.revealInDir).toHaveBeenCalledWith('D:\\out\\parts\\part-001.log');

    mask.close();
  });
});
