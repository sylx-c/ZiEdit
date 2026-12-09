// TabStore 单元测试（001-AC-2 / 001-AC-3 的逻辑层验证）
import { describe, expect, it, vi } from 'vitest';
import { TabStore } from './state';
import type { SessionState, TabState } from './ipc';

function tab(path: string, route: 'text' | 'image' = 'text'): TabState {
  return { path, route, language: route === 'text' ? 'JSON' : null, scroll: 0, bookmarks: [] };
}

describe('Markdown 会话模式', () => {
  it('迁移 split，保留三种合法值，并忽略损坏值和非 Markdown 标签', () => {
    const store = new TabStore();
    const savedTabs = ['split', 'edit', 'md', 'wysiwyg', 'unknown', 3].map((mdMode, i) => ({
      ...tab(`${i}.md`), language: 'Markdown', mdMode,
    }));
    const raw = { tabs: [...savedTabs, { ...tab('text.json'), mdMode: 'md' }], activeIndex: 3 } as SessionState;
    expect(store.restore(raw)).toBe(7);
    expect(store.session().tabs.map(t => t.mdMode)).toEqual(['edit', 'edit', 'md', 'wysiwyg', undefined, undefined, undefined]);
    expect(store.active()?.path).toBe('3.md');
  });

  it('持久化合法选择并在切出 Markdown 语言时清除', () => {
    const onSave = vi.fn();
    const store = new TabStore({ onSave });
    store.open({ ...tab('note.md'), language: 'Markdown' });
    store.setMarkdownMode('note.md', 'md');
    expect(onSave.mock.lastCall?.[0].tabs[0].mdMode).toBe('md');
    store.setTabLanguage('note.md', 'JSON');
    expect(onSave.mock.lastCall?.[0].tabs[0]).not.toHaveProperty('mdMode');
  });
});

describe('TabStore.open（001-AC-2 重复打开激活）', () => {
  it('首次打开新建标签并激活', () => {
    const s = new TabStore();
    expect(s.open(tab('a.txt'))).toBe('new');
    expect(s.tabs).toHaveLength(1);
    expect(s.activeIndex).toBe(0);
  });

  it('重复打开同一路径激活已有标签，不新增', () => {
    const s = new TabStore();
    s.open(tab('a.txt'));
    s.open(tab('b.txt'));
    expect(s.tabs).toHaveLength(2);
    expect(s.open(tab('a.txt'))).toBe('activated');
    expect(s.tabs).toHaveLength(2);
    expect(s.activeIndex).toBe(0);
  });

  it('批 5 缺陷修复：激活已存在标签时以本次探测路由刷新（富预览回退不再永久粘连）', () => {
    const s = new TabStore();
    s.open(tab('a.docx'));
    // 模拟：旧会话恢复/富预览回退把标签写成 text，滚动停在 120
    s.setRoute('a.docx', 'text');
    s.setScroll('a.docx', 120);
    // 重新打开：open_file 探测返回 rich → 激活时刷新路由并重置滚动
    expect(s.open({ ...tab('a.docx'), route: 'rich' })).toBe('activated');
    expect(s.tabs[0]!.route).toBe('rich');
    expect(s.tabs[0]!.scroll).toBe(0);
    // 同路由再次激活：滚动位置保持（不重置）
    s.setScroll('a.docx', 88);
    s.open({ ...tab('a.docx'), route: 'rich' });
    expect(s.tabs[0]!.scroll).toBe(88);
  });

  it('批 6 复验 L9：用户显式锁定的路由不被重开探测/自动写入覆盖', () => {
    const s = new TabStore();
    s.open({ ...tab('a.docx'), route: 'rich' });
    // 用户经视图菜单显式切 text（锁定）并滚动
    s.setRoute('a.docx', 'text', { lock: true });
    s.setScroll('a.docx', 77);
    // 重新打开（探测 rich）：锁定路由保持、滚动保留
    expect(s.open({ ...tab('a.docx'), route: 'rich' })).toBe('activated');
    expect(s.tabs[0]!.route).toBe('text');
    expect(s.tabs[0]!.routeLocked).toBe(true);
    expect(s.tabs[0]!.scroll).toBe(77);
    // 自动写入（富预览回退形态）同样让位
    s.setRoute('a.docx', 'rich');
    expect(s.tabs[0]!.route).toBe('text');
    // 用户显式切回 rich：可写且锁定跟随
    s.setRoute('a.docx', 'rich', { lock: true });
    expect(s.tabs[0]!.route).toBe('rich');
    // 会话往返（JSON 序列化）保留锁定：恢复后重开仍不被 rich 覆盖
    s.setRoute('a.docx', 'text', { lock: true });
    const restored = new TabStore();
    restored.restore(JSON.parse(JSON.stringify(s.session())));
    restored.open({ ...tab('a.docx'), route: 'rich' });
    expect(restored.tabs[0]!.route).toBe('text');
    expect(restored.tabs[0]!.routeLocked).toBe(true);
  });
});

describe('TabStore.close', () => {
  it('关闭当前标签后激活末尾', () => {
    const s = new TabStore();
    s.open(tab('a')); s.open(tab('b')); s.open(tab('c'));
    s.close(2);
    expect(s.activeIndex).toBe(1);
  });

  it('关闭前面的标签修正活动索引', () => {
    const s = new TabStore();
    s.open(tab('a')); s.open(tab('b')); s.open(tab('c'));
    s.activate(2);
    s.close(0);
    expect(s.activeIndex).toBe(1);
    expect(s.tabs.map(t => t.path)).toEqual(['b', 'c']);
  });

  it('全部关闭后回到空状态', () => {
    const s = new TabStore();
    s.open(tab('a'));
    s.close(0);
    expect(s.tabs).toHaveLength(0);
    expect(s.active()).toBeNull();
  });
});

describe('会话序列化与恢复（001-AC-3）', () => {
  it('session → restore 往返一致', () => {
    const s1 = new TabStore();
    s1.open(tab('a')); s1.open({ ...tab('x.bin', 'image') });
    s1.activate(0);
    const snap: SessionState = s1.session();
    const s2 = new TabStore();
    expect(s2.restore(snap)).toBe(2);
    expect(s2.session()).toEqual(snap);
  });

  it('软换行按标签记忆：开启写入会话、关闭移除字段，恢复时保留；缺字段与非法值按关', () => {
    const onSave = vi.fn();
    const s = new TabStore({ onSave });
    s.open(tab('a.txt'));
    onSave.mockClear();
    s.setWrap('a.txt', true);
    expect(onSave.mock.lastCall?.[0].tabs[0].wrap).toBe(true);
    s.setWrap('a.txt', true); // 值未变不重复落盘
    expect(onSave).toHaveBeenCalledTimes(1);
    const restored = new TabStore();
    expect(restored.restore({ tabs: [{ ...tab('a.txt'), wrap: true }, { ...tab('b.txt'), wrap: 'yes' } as unknown as TabState], activeIndex: 0 })).toBe(2);
    expect(restored.session().tabs.map(t => t.wrap)).toEqual([true, undefined]);
    restored.setWrap('a.txt', false);
    expect(restored.session().tabs[0]).not.toHaveProperty('wrap');
  });

  it('非法输入恢复 0 个且不抛错', () => {
    const s = new TabStore();
    expect(s.restore(null)).toBe(0);
    expect(s.restore({ tabs: 'x' } as unknown as SessionState)).toBe(0);
    expect(
      s.restore({ tabs: [{ path: 1, route: 'text' }] as unknown as TabState[], activeIndex: 0 })
    ).toBe(0);
  });

  it('超限草稿恢复不丢正文：内容与标记保留，会话保存写回原稿', () => {
    const onSave = vi.fn();
    const onNotice = vi.fn();
    const s = new TabStore({ onSave, onNotice });
    const big = 'x'.repeat(10 * 1024 * 1024 + 1);
    const n = s.restore({ tabs: [{ ...tab('draft://1'), draftContent: big }], activeIndex: 0 });
    expect(n).toBe(1);
    // 正文原样保留（唯一副本，置空会被后续会话保存覆盖丢失）
    expect(s.tabs[0]!.draftContent).toBe(big);
    expect(s.tabs[0]!.oversizedDraft).toBe(true);
    expect(onNotice).toHaveBeenCalledWith({ oversizedDrafts: 1 });
    // emit 出的会话（即将要落盘的）仍带原稿
    expect(onSave.mock.lastCall?.[0].tabs[0].draftContent).toBe(big);
    // 正常大小草稿不带标记、不触发通知
    const s2 = new TabStore({ onNotice });
    s2.restore({ tabs: [{ ...tab('draft://2'), draftContent: 'small' }], activeIndex: 0 });
    expect(s2.tabs[0]!.draftContent).toBe('small');
    expect(s2.tabs[0]!.oversizedDraft).toBeUndefined();
    expect(onNotice).toHaveBeenCalledTimes(1);
  });

  it('超限 Markdown 草稿：语言/模式等编辑元数据变化不丢正文与只读标记', () => {
    const s = new TabStore();
    const big = 'm'.repeat(10 * 1024 * 1024 + 1);
    s.restore({ tabs: [{ ...tab('draft://7'), language: 'Markdown', mdMode: 'wysiwyg', draftContent: big }], activeIndex: 0 });
    expect(s.tabs[0]!.oversizedDraft).toBe(true);
    expect(s.tabs[0]!.draftContent).toBe(big);
    // 元数据变化（切语言 / 切模式）只改字段，不得重建标签丢失标记与正文
    s.setTabLanguage('draft://7', 'JSON');
    expect(s.tabs[0]!.oversizedDraft).toBe(true);
    expect(s.tabs[0]!.draftContent).toBe(big);
    expect(s.tabs[0]!.mdMode).toBeUndefined();
    // 会话（即将落盘的）仍带原稿
    expect(s.session().tabs[0]!.draftContent).toBe(big);
  });

  it('不兼容会话：未知路由收编为 text、超限草稿正文随收编保留、冲突对比伪标签丢弃', () => {
    const s = new TabStore();
    const big = 'z'.repeat(10 * 1024 * 1024 + 1);
    const n = s.restore({ tabs: [
      { ...tab('draft://8'), route: 'prose-x' as unknown as TabState['route'], draftContent: big },
      { ...tab('compare-conflict://a'), route: 'text' },
    ], activeIndex: 1 });
    expect(n).toBe(1); // 冲突对比标签随进程消亡，不进恢复
    expect(s.tabs[0]!.route).toBe('text'); // 未知路由收编，不静默丢弃标签
    expect(s.tabs[0]!.draftContent).toBe(big); // 收编不丢唯一副本
    expect(s.tabs[0]!.oversizedDraft).toBe(true);
    expect(s.session().tabs[0]!.draftContent).toBe(big); // 落盘会话仍含原稿
  });

  it('F001-02：image 路由标签恢复不丢弃（规则 5 不挑路由）', () => {
    const s = new TabStore();
    const n = s.restore({
      tabs: [tab('a'), tab('b.log'), { ...tab('p.png'), route: 'image' }],
      activeIndex: 2,
    });
    expect(n).toBe(3);
    expect(s.tabs[2]).toMatchObject({ path: 'p.png', route: 'image' });
    expect(s.activeIndex).toBe(2);
    // 未知路由值一律按 text 收编（向前兼容：旧会话的路由值不致丢失标签）
    const s2 = new TabStore();
    expect(
      s2.restore({ tabs: [{ ...tab('z'), route: 'video' }] as unknown as TabState[], activeIndex: 0 })
    ).toBe(1);
    expect(s2.tabs[0]).toMatchObject({ path: 'z', route: 'text' });
  });

  it('变更触发持久化回调（防抖由外层负责，此处验证直调）', () => {
    const onSave = vi.fn();
    const s = new TabStore({ onSave });
    s.open(tab('a'));
    expect(onSave).toHaveBeenCalled();
  });

  it('冲突对比标签只属于当前进程：不写入会话，旧会话里残留的在恢复时丢弃', () => {
    const CONFLICT = 'compare-conflict://C%3A%5Cdoc.md';
    const s = new TabStore();
    s.open(tab('a')); s.open(tab('b')); s.open({ ...tab(CONFLICT), language: null }); s.open(tab('c'));
    s.activate(2);
    expect(s.tabs).toHaveLength(4);
    // 快照不含它；激活位落到相邻的存活标签，且指向真实存在的标签
    const snap = s.session();
    expect(snap.tabs.map(t => t.path)).toEqual(['a', 'b', 'c']);
    expect(snap.activeIndex).toBeLessThan(3);
    expect(snap.tabs[snap.activeIndex]!.path).not.toBe(CONFLICT);
    // 它不在首位/末位时其余标签的激活位不受影响
    s.activate(3);
    expect(s.session().activeIndex).toBe(2);
    // 恢复：手改/旧版会话文件带着它进来 → 直接丢弃，其余标签与激活位按原位置重解
    const r = new TabStore();
    expect(r.restore({ tabs: [tab('a'), { ...tab(CONFLICT), language: null }, tab('b'), tab('c')], activeIndex: 3 })).toBe(3);
    expect(r.tabs.map(t => t.path)).toEqual(['a', 'b', 'c']);
    expect(r.active()?.path).toBe('c');
    expect(r.restore({ tabs: [tab('a'), { ...tab(CONFLICT), language: null }], activeIndex: 1 })).toBe(1);
    expect(r.active()?.path).toBe('a');
    // 往返：恢复后的会话与原快照一致
    const again = new TabStore();
    again.restore(JSON.parse(JSON.stringify(snap)));
    expect(again.session()).toEqual(snap);
  });
});

describe('P0-2/Z2-31 closeByPath：关闭守卫按 path 解索引（防对话框窗口索引漂移）', () => {
  it('按 path 关闭存在的标签并保持 active 语义', () => {
    const s = new TabStore();
    s.open(tab('a')); s.open(tab('b')); s.open(tab('c'));
    s.activate(1);
    expect(s.closeByPath('b')).toBe(true);
    expect(s.tabs.map(t => t.path)).toEqual(['a', 'c']);
    expect(s.activeIndex).toBe(1); // 关闭的是活动标签：继任者（c）占同槽——与 close() 既有语义一致
  });

  it('path 不存在返回 false 不动标签', () => {
    const s = new TabStore();
    s.open(tab('a'));
    expect(s.closeByPath('zz')).toBe(false);
    expect(s.tabs.length).toBe(1);
  });

  it('漂移场景：捕获期索引 vs 确认期按 path——按 path 关的是确认对象本身', () => {
    // 复现 Z2-31 形状：打开对话框时 b 的索引是 1；确认前 a 被移除使 b 漂到 0。
    // 旧实现 store.close(1) 会关掉 c；closeByPath('b') 关的是 b。
    const s = new TabStore();
    s.open(tab('a')); s.open(tab('b')); s.open(tab('c'));
    const staleIndex = 1;
    s.close(0); // 对话框打开期间其它标签先关
    s.close(staleIndex); // 旧实现：关掉的是 c（错）
    expect(s.tabs.map(t => t.path)).toEqual(['b']); // 旧实现留下 b——未确认者幸存、无辜者被关
    const s2 = new TabStore();
    s2.open(tab('a')); s2.open(tab('b')); s2.open(tab('c'));
    s2.close(0);
    s2.closeByPath('b');
    expect(s2.tabs.map(t => t.path)).toEqual(['c']); // 新实现：确认谁关谁
  });
});
