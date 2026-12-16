// @vitest-environment jsdom
// 全量审计缺陷修复回归：状态栏编码格、Markdown 字数文案、源码编辑面列参考线。
import { required } from './required';
import { describe, expect, it, vi } from 'vitest';
import { shell, startShell, settle } from './shell-behavior-harness';
import { ENC_TARGETS, encodeConvertSave, openFile, type TabState } from '../src/common/ipc';
import { setLang, t, tf } from '../src/common/i18n';
import { TabStore } from '../src/common/state';
import { createTabbar, type TabbarCtx } from '../src/shell/tabbar';
import type { CtxMenuItem } from '../src/shell/chrome';
import { encodeConvertDialog } from '../src/shell/panels';

describe('状态栏编码格：任意可编辑文本视图都能切换编码', () => {
  it('源码编辑面点击编码格弹出与「转换编码另存」同一张常用编码表，选择后按新编码重读', async () => {
    vi.mocked(openFile).mockImplementation(async (path: string) => ({ path, len: 10, modifiedMs: 100, route: 'text', language: null, readonly: false, binary: false }));
    await startShell();
    shell.cli(['C:\\notes.txt']);
    await settle();
    await vi.waitFor(() => expect(shell.edit).not.toBeNull(), { timeout: 10000 });
    const before = shell.edit;
    const enc = required([...document.querySelectorAll<HTMLElement>('.st-cell')].find(el => el.getAttribute('aria-label') === t('st.tip.enc')));
    enc.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const items = [...document.querySelectorAll<HTMLElement>('.ctx-menu div')].map(el => el.textContent ?? '');
    expect(items.length).toBeGreaterThanOrEqual(ENC_TARGETS.length);
    for (const e of ENC_TARGETS) expect(items.some(x => x.includes(e)), e).toBe(true);
    required([...document.querySelectorAll<HTMLElement>('.ctx-menu div')].find(el => el.textContent?.includes('GBK'))).click();
    await settle();
    // 哨兵重挂：换了一个新的编辑面实例，并按新编码读取
    await vi.waitFor(() => expect(shell.edit).not.toBe(before));
    expect(shell.edit.opts.encoding).toBe('GBK');
  }, 15000);

  it('「转换编码另存」的目标下拉与编码表一致：含 UTF-32LE / UTF-32BE 两个四字节目标，另存时按所选目标名交给后端', async () => {
    const body = encodeConvertDialog({ path: 'C:\\notes\\a.txt', fromEnc: 'GBK', title: '转换编码另存', flash: vi.fn() });
    const sel = required(body.querySelector<HTMLSelectElement>('select'));
    const options = [...sel.options].map(o => o.value);
    expect(options).toEqual([...ENC_TARGETS]);
    expect(options).toEqual(expect.arrayContaining(['UTF-32LE', 'UTF-32BE']));
    sel.value = 'UTF-32BE';
    shell.saveDialog.mockReset();
    shell.saveDialog.mockResolvedValueOnce('D:\\out\\a.utf32be');
    vi.mocked(encodeConvertSave).mockReset();
    vi.mocked(encodeConvertSave).mockResolvedValueOnce(12);
    required([...body.querySelectorAll('button')].find(b => b.textContent === t('cmp.saveAsNew'))).click();
    await vi.waitFor(() => expect(encodeConvertSave).toHaveBeenCalledTimes(1));
    expect(vi.mocked(encodeConvertSave).mock.calls[0]).toEqual(['C:\\notes\\a.txt', 'D:\\out\\a.utf32be', 'UTF-32BE']);
  });
});

describe('Markdown 状态栏字数文案与实际统计维度一致', () => {
  it('中英文标签都写「段落」而不是「行」，字数是总字词数而不是字符数', () => {
    setLang('zh-CN');
    expect(t('st.mdCount')).toContain('段');
    expect(t('st.mdCount')).not.toContain('行');
    expect(t('st.tip.mdCount')).toContain('段');
    expect(t('st.tip.mdCount')).not.toContain('行');
    setLang('en-US');
    expect(t('st.mdCount')).toContain('words');
    expect(t('st.mdCount')).toContain('paragraphs');
    expect(t('st.mdCount')).not.toMatch(/chars|lines/);
    expect(t('st.tip.mdCount')).not.toMatch(/lines/);
    expect(tf('st.mdCount', 12, 3)).toBe('12 words · 3 paragraphs');
    setLang('zh-CN');
  });
});

describe('标签右键菜单与批量关闭', () => {
  const tab = (path: string): TabState => ({ path, route: 'text', language: null } as unknown as TabState);
  function rig(closeTabGuarded: TabbarCtx['docs']['closeTabGuarded'], paths: string[]) {
    const store = new TabStore();
    for (const path of paths) store.open(tab(path));
    let items: CtxMenuItem[] = [];
    const ctx = {
      state: { store },
      docs: { closeTabGuarded, promptRename: () => {} },
      chrome: {
      menu: (next: CtxMenuItem[]) => { items = next; return document.createElement('div'); },

      pathMenuItems: (path: string) => [['COPY ' + path, () => {}]],
      tabbar: document.createElement('div'),
      },
      openCompare: () => {}, openNlConvertDialog: () => {},
    } as unknown as TabbarCtx;
    const bar = createTabbar(ctx);
    return {
      store,
      open: (path: string, index: number) => { bar.tabMenu(path, index, 0, 0); },
      labels: () => items.map(item => (typeof item === 'string' ? item : item[0])),
      click: (label: string) => { (items.find(item => typeof item !== 'string' && item[0] === label) as [string, () => void])[1](); },
    };
  }

  it('伪标签右键只有关闭类操作；真实文件标签有磁盘路径操作但不再有校验和', () => {
    const r = rig(async () => true, ['C:\\a.txt', 'draft://x', 'compare://a|b', 'tail://']);
    r.open('C:\\a.txt', 0);
    expect(r.labels()).toContain('COPY C:\\a.txt');
    expect(r.labels()).toContain(t('ctx.openWith'));
    expect(r.labels()).not.toContain(t('ctx.checksum'));
    const closeOnly = [t('common.close'), t('ctx.closeOther'), t('ctx.closeRight'), t('ctx.closeAll')];
    for (const [index, path] of [[1, 'draft://x'], [2, 'compare://a|b'], [3, 'tail://']] as const) {
      r.open(path, index);
      expect(r.labels(), path).toEqual(closeOnly);
    }
  });

  it('批量关闭串行逐个等待守卫：前一个未决时不问下一个，取消即中止后续', async () => {
    const resolvers: Array<(closed: boolean) => void> = [];
    const guarded = vi.fn((_i: number) => new Promise<boolean>(resolve => { resolvers.push(resolve); }));
    const r = rig(guarded, ['C:\\a.txt', 'C:\\b.txt', 'C:\\c.txt']);
    r.open('C:\\a.txt', 0);
    r.click(t('ctx.closeAll'));
    expect(guarded).toHaveBeenCalledTimes(1);
    expect(guarded.mock.calls[0]).toEqual([2]);
    expect(resolvers).toHaveLength(1);
    resolvers[0](false);
    await settle();
    expect(guarded).toHaveBeenCalledTimes(1);
    expect(r.store.tabs).toHaveLength(3);
    // 全部确认：从末尾到开头逐个关闭
    r.open('C:\\a.txt', 0);
    r.click(t('ctx.closeAll'));
    for (let k = 0; k < 3; k++) {
      await vi.waitFor(() => expect(resolvers).toHaveLength(k + 2));
      resolvers[k + 1](true);
      await settle();
    }
    expect(guarded.mock.calls.map(call => call[0])).toEqual([2, 2, 1, 0]);
  });

  it('关闭右侧只涉及右侧标签，关闭其他保留当前标签', async () => {
    const guarded = vi.fn(async (_index: number) => true);
    const r = rig(guarded, ['C:\\a.txt', 'C:\\b.txt', 'C:\\c.txt']);
    r.open('C:\\b.txt', 1);
    r.click(t('ctx.closeRight'));
    await settle();
    expect(guarded.mock.calls.map(call => call[0])).toEqual([2]);
    guarded.mockClear();
    r.open('C:\\b.txt', 1);
    r.click(t('ctx.closeOther'));
    await settle();
    expect(guarded.mock.calls.map(call => call[0])).toEqual([2, 0]);
  });
});
