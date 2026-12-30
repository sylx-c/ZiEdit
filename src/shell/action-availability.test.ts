// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import { ActionRegistry, buildToolbar, buildMenubar } from './chrome';
import { createActionRegistry, type ActionRegistryCtx } from './action-registry';
import { trackView, type WorkbenchViewContract } from './view-capabilities';
import { t } from '../common/i18n';
import * as ipc from '../common/ipc';

function stubProxy(): object {
  return new Proxy(function stub() {}, {
    get: (_target, key) => (typeof key === 'symbol' || key === 'then' ? undefined : stubProxy()),
    apply: () => stubProxy(),
    construct: () => stubProxy(),
  });
}

function makeRegistryCtx(overrides: {
  tab?: { path: string; route: string; language: string | null };
  mode?: string;
  currentView?: object | null;
  currentMarkdown?: object | undefined;
  activeInstance?: object | null;
  mdImageIngest?: boolean;
  undoDepth?: number;
  redoDepth?: number;
  withEdit?: ReturnType<typeof vi.fn>;
  refreshViewCommands?: ReturnType<typeof vi.fn>;
}) {
  const tab = overrides.tab ?? { path: 'C:\\doc.md', route: 'text', language: 'Markdown' };
  const withEdit = overrides.withEdit ?? vi.fn();
  const refreshViewCommands = overrides.refreshViewCommands ?? vi.fn();
  const stateObj: Record<string, unknown> = {
    activeTab: () => tab,
    activeMode: () => overrides.mode ?? 'edit',
    modeOf: () => overrides.mode ?? 'edit',
    currentView: overrides.currentView ?? null,
    currentMarkdown: overrides.currentMarkdown,
    cmpView: null,
    settings: { readOnlyMode: false },
    tabLock: new Set<string>(),
    activity: {
      current: overrides.activeInstance
        ? { instance: overrides.activeInstance, providers: { edit: { canEdit: true } } }
        : null,
      pending: false,
    },
  };
  const chromeObj: Record<string, unknown> = {
    withEdit,
    refreshViewCommands,
  };
  const docsObj: Record<string, unknown> = {
    store: { sizes: new Map<string, number>(), buffers: new Map(), drafts: new Map() },
    mdImageIngestContext: () => overrides.mdImageIngest === true,
    rgbaToPng: vi.fn(async () => null),
    ingestImageBytes: vi.fn(async () => undefined),
    newDraft: vi.fn(),
  };
  const ctx = new Proxy(
    {
      state: stateObj,
      chrome: chromeObj,
      docs: docsObj,
      modeLock: new Map(),
      EDIT_LIMIT: 10 * 1024 * 1024,
      undoDepth: () => overrides.undoDepth ?? 0,
      redoDepth: () => overrides.redoDepth ?? 0,
    } as Record<string, unknown>,
    { get: (target, key) => (key in target ? target[key as string] : stubProxy()) },
  ) as unknown as ActionRegistryCtx;
  return { ...createActionRegistry(ctx), withEdit, refreshViewCommands, docsObj };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('操作状态与执行共用守卫', () => {
  it('菜单、按钮、快捷键都受实时可用性保护，显示原因', () => {
    const reg = new ActionRegistry(), run = vi.fn();
    let locked = true;
    reg.add({ id: 'save', label: 'act.save', shortcut: 'Ctrl+S', group: 'file', run,
      availability: () => ({ enabled: !locked, reasonKey: locked ? 'action.readOnly' : undefined }) });
    const root = document.createElement('div');
    const toolbar = buildToolbar(root, () => ({ left: [{ action: 'save' }] }), reg);
    toolbar.refresh();
    const button = root.querySelector('button');
    expect(button).not.toBeNull();
    if (!button) return;
    expect(button.title).toContain(t('action.readOnly'));
    button.click();
    expect(reg.dispatch(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }))).toBe(false);
    const menuRoot = document.createElement('div');
    const menu = buildMenubar(menuRoot, [{ label: 'menu.file', entries: () => [{ action: 'save' }] }], reg);
    menu.open(0);
    expect(menuRoot.querySelector('.menu-action')?.getAttribute('aria-disabled')).toBe('true');
    expect(run).not.toHaveBeenCalled();
    locked = false; toolbar.refresh();
    button.click();
    expect(reg.dispatch(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }))).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
    menu.dispose();
  });

  it('布尔接口继续生效；动态注册后快捷键索引更新', () => {
    const reg = new ActionRegistry(), run = vi.fn();
    reg.dispatch(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }));
    reg.add({ id: 'save', label: 'save', group: 'file', shortcut: 'Ctrl+S', run, enabled: () => false });
    expect(reg.isEnabled('save')).toBe(false);
    expect(reg.run('save')).toBe(false);
    reg.add({ id: 'save', label: 'save', group: 'file', shortcut: 'Ctrl+S', run });
    expect(reg.dispatch(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }))).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });
});

describe('统一编辑动作分发（edit-surface-dispatch）', () => {
  it('Markdown 即时渲染支持菜单/工具栏剪切、复制、粘贴、全选与撤销重做', () => {
    const markdown = {
      path: 'C:\\doc.md',
      isReadOnly: false,
      canUndo: vi.fn(() => true),
      canRedo: vi.fn(() => true),
      undo: vi.fn(),
      redo: vi.fn(),
      selectAll: vi.fn(),
      copySelectionText: vi.fn(() => 'selected'),
      execContextAction: vi.fn(() => true),
    };
    const { reg } = makeRegistryCtx({
      tab: { path: 'C:\\doc.md', route: 'text', language: 'Markdown' },
      mode: 'wysiwyg',
      currentMarkdown: markdown,
      activeInstance: markdown,
    });
    expect(reg.isEnabled('edit.undo')).toBe(true);
    expect(reg.isEnabled('edit.redo')).toBe(true);
    expect(reg.isEnabled('edit.cut')).toBe(true);
    expect(reg.isEnabled('edit.copy')).toBe(true);
    expect(reg.isEnabled('edit.paste')).toBe(true);
    expect(reg.isEnabled('edit.selectAll')).toBe(true);

    expect(reg.run('edit.cut')).toBe(true);
    expect(markdown.execContextAction).toHaveBeenCalledWith('cut');
    expect(reg.run('edit.copy')).toBe(true);
    expect(markdown.execContextAction).toHaveBeenCalledWith('copy');
    expect(reg.run('edit.paste')).toBe(true);
    expect(markdown.execContextAction).toHaveBeenCalledWith('paste');
    expect(reg.run('edit.selectAll')).toBe(true);
    expect(markdown.selectAll).toHaveBeenCalledOnce();
    expect(reg.run('edit.undo')).toBe(true);
    expect(markdown.undo).toHaveBeenCalledOnce();
    expect(reg.run('edit.redo')).toBe(true);
    expect(markdown.redo).toHaveBeenCalledOnce();
  });

  it('CSV 表格按可选能力点亮撤销、重做与粘贴，并派发到表格实例', () => {
    let undoable = true;
    let redoable = false;
    const csvTable = {
      canEdit: true,
      canUndo: () => undoable,
      canRedo: () => redoable,
      undo: vi.fn(() => { undoable = false; redoable = true; }),
      redo: vi.fn(() => { undoable = true; redoable = false; }),
      paste: vi.fn(),
      copySelection: vi.fn(),
      selectAll: vi.fn(),
    };
    trackView({
      kind: 'csv',
      tabKey: 'C:\\data.csv#text#csv',
      instance: csvTable,
      epoch: 1,
      phase: 'active',
      released: false,
      providers: { table: csvTable as never, edit: { canEdit: true } },
    } as WorkbenchViewContract);
    const { reg } = makeRegistryCtx({
      tab: { path: 'C:\\data.csv', route: 'text', language: 'CSV' },
      mode: 'csv',
      currentView: csvTable,
      activeInstance: csvTable,
    });
    expect(reg.isEnabled('edit.undo')).toBe(true);
    expect(reg.isEnabled('edit.redo')).toBe(false);
    expect(reg.isEnabled('edit.paste')).toBe(true);
    expect(reg.run('edit.undo')).toBe(true);
    expect(csvTable.undo).toHaveBeenCalledOnce();
    expect(reg.isEnabled('edit.redo')).toBe(true);
    expect(reg.run('edit.redo')).toBe(true);
    expect(csvTable.redo).toHaveBeenCalledOnce();
    expect(reg.run('edit.paste')).toBe(true);
    expect(csvTable.paste).toHaveBeenCalledOnce();
    expect(reg.run('edit.copy')).toBe(true);
    expect(csvTable.copySelection).toHaveBeenCalledWith('selection');
    expect(reg.run('edit.selectAll')).toBe(true);
    expect(csvTable.selectAll).toHaveBeenCalledOnce();
  });

  it('draft:// JSON 与 XML 草稿放开格式化并就地写回', async () => {
    const formatJsonSpy = vi.spyOn(ipc, 'formatJson').mockResolvedValue('{\n  "a": 1\n}');
    const applyFormatted = vi.fn(() => true);
    const source = {
      view: { state: EditorState.create({ doc: '{"a":1}' }) },
      getContent: () => '{"a":1}',
      applyFormatted,
    };
    const { reg } = makeRegistryCtx({
      tab: { path: 'draft://1', route: 'text', language: 'JSON' },
      mode: 'edit',
      currentView: source,
      activeInstance: source,
    });
    expect(reg.isEnabled('edit.format')).toBe(true);
    expect(reg.run('edit.format')).toBe(true);
    await vi.waitFor(() => expect(applyFormatted).toHaveBeenCalledWith('{\n  "a": 1\n}'));
    expect(formatJsonSpy).toHaveBeenCalledWith('{"a":1}');
  });

  it('Markdown 源码粘贴取消 100ms 延迟，无图片时立即可回退文本粘贴', async () => {
    const clipSpy = vi.spyOn(ipc, 'clipboardReadImage').mockResolvedValue(null);
    const cmPaste = vi.fn();
    const withEdit = vi.fn((fn: (v: { cmPaste: () => void }) => void) => fn({ cmPaste }));
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const { reg } = makeRegistryCtx({
      tab: { path: 'C:\\doc.md', route: 'text', language: 'Markdown' },
      mode: 'edit',
      mdImageIngest: true,
      withEdit,
    });
    expect(reg.run('edit.paste')).toBe(true);
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(cmPaste).toHaveBeenCalledOnce());
    expect(clipSpy).toHaveBeenCalledOnce();
  });
});
