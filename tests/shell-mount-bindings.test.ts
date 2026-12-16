// @vitest-environment jsdom
// 006-r4 审查修复的回归锁（壳层挂载失败与懒加载绑定）：
// - S02-1：view-router 的 CSV 分支里 xlsxOpen / currentEncoding / csv.mount 的拒绝必须被接住并提示——
//   修前 mountView 整体 reject，而调用方只 .then 不 .catch：未处理拒绝，视图区空白且没有任何提示。
// - S02-4：loadRichDocx 返回真实构造器，实例身份一致、切走时走 destroy()。
// - S02-5 / S02-6：伴生绑定失败不静默；模块加载失败不被永久缓存。
import { required } from './required';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const csv = vi.hoisted(() => ({ views: [] as Array<{ path: string; host: HTMLElement; destroyed: boolean }>, failNextMount: null as Error | null }));
const rich = vi.hoisted(() => ({ views: [] as Array<{ path: string; host: HTMLElement; destroyed: boolean }> }));

vi.mock('../src/csv-view/table', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/csv-view/table')>();
  return { ...actual,
    /** 表格替身：只承载挂载、销毁与可注入的挂载失败（记录读取由 csv-view 的测试覆盖）。 */
    CsvView: class {
      commitPendingEdit(): void { /* 假视图没有编辑框 */ }
      onDirtyChange?: () => void; dirty = false; destroyed = false; delimiter = ','; canEdit = true;
      constructor(public host: HTMLElement, public path: string) { csv.views.push(this); }
      async mount() { if (csv.failNextMount) throw csv.failNextMount; }
      /** 与真实 CsvView 一致：destroy 只停内部状态，不摘宿主——宿主由路由层清（clearViewarea）。 */
      destroy() { this.destroyed = true; }
      setFontSize() {} setDelim() {}
      // 工作簿（xlsx）挂载链会用到：工作表栏与按表记忆的滚动位置
      setSheetBar() {} getScrollPos() { return { top: 0, left: 0 }; } restoreScroll() {}
    },
  };
});
vi.mock('../src/docx-rich/view', () => ({
  /** 富预览替身：只承载挂载与销毁（渲染与导航由 docx-rich 的测试覆盖）。
   *  setPaper 是 007 的纸张外观入口，挂载分支会调用；替身必须带上，否则分支抛错后走回退文本投影。 */
  RichDocxView: class {
    destroyed = false;
    constructor(public host: HTMLElement, public path: string) { rich.views.push(this); }
    async mount() {}
    setPaper() {}
    destroy() { this.destroyed = true; this.host.remove(); }
  },
}));

import { shell, startShell, settle } from './shell-behavior-harness';
import { openFile, textOpen, xlsxOpen, type OpenedInfo, type TextOpenResult } from '../src/common/ipc';
import { tf } from '../src/common/i18n';
import { hasViewCapability, type ViewCapability } from '../src/shell/view-capabilities';

// 表格模块经真实模块图加载（替身只换 CsvView 类）：首次加载要等真实计时器，而 start() 之后是假计时器，
// 先在任何假计时器之前预热模块缓存。
await import('../src/csv-view/table');

const openInfo = (path: string): OpenedInfo => ({
  path, len: 10, modifiedMs: 100, binary: false, route: path.endsWith('.docx') ? 'rich' : 'text',
  language: path.endsWith('.csv') ? 'CSV' : path.endsWith('.xlsx') ? 'Xlsx' : path.endsWith('.docx') ? 'Docx' : null,
  readonly: false,
});
const textOpenOk = (path: string): TextOpenResult => ({
  path, len: 10, encoding: { name: 'UTF-8', source: 'heuristic', verified: true }, newline: 'lf', mixed: false, totalLines: 1, indexReady: true,
});
const viewarea = () => required(document.getElementById('viewarea'));

/** 等条件成立（假计时器下只让微任务；真实计时器下每轮让出一次事件循环）。 */
async function until(ready: () => boolean, label = '条件'): Promise<void> {
  for (let i = 0; i < 400 && !ready(); i++) {
    await settle();
    if (!vi.isFakeTimers()) await new Promise(resolve => setTimeout(resolve, 0));
  }
  expect(ready(), label).toBe(true);
}

beforeEach(() => {
  csv.views.length = 0;
  csv.failNextMount = null;
  rich.views.length = 0;
  vi.mocked(openFile).mockImplementation(async path => openInfo(path));
});
afterEach(() => {
  vi.mocked(xlsxOpen).mockReset().mockResolvedValue(null as never);
  vi.mocked(textOpen).mockReset().mockImplementation(async path => textOpenOk(path));
  vi.clearAllTimers();
  vi.useRealTimers();
});

async function start(...paths: string[]): Promise<void> {
  vi.useFakeTimers();
  await startShell();
  shell.cli(paths);
}

describe('S02-1：CSV / XLSX 挂载链上的拒绝被接住', () => {
  it('工作簿探测被拒（被占用/损坏）→ 提示打开失败，视图区不留空壳，重载后可恢复', async () => {
    vi.mocked(xlsxOpen).mockRejectedValueOnce(new Error('workbook locked'));
    await start('C:\\book.xlsx');
    await until(() => shell.flash.mock.calls.length > 0, '应提示打开失败');
    expect(shell.flash).toHaveBeenCalledWith(tf('err.openFail', 'workbook locked'));
    expect(viewarea().children).toHaveLength(0);
    expect(csv.views).toHaveLength(0); // 探测失败不构造视图
    // 干净标签的 F5 走哨兵重挂：第二次探测成功后表格就位
    shell.actions.run('file.reload');
    await until(() => csv.views.length > 0, '重载后表格应挂上');
    expect(required(csv.views.at(-1)).path).toBe('C:\\book.xlsx');
    expect(viewarea().children).toHaveLength(1);
  });

  it('编码探测失败（文件暂不可读且无缓存编码）→ 提示打开失败；可读后重载恢复', async () => {
    const path = 'C:\\a.csv';
    let probeFails = true;
    vi.mocked(textOpen).mockImplementation(async target => {
      if (target === path && probeFails) throw new Error('sharing violation');
      return textOpenOk(target);
    });
    await start(path);
    await until(() => shell.flash.mock.calls.length > 0, '应提示打开失败');
    expect(shell.flash).toHaveBeenCalledWith(tf('err.openFail', '无法确定原编码'));
    expect(csv.views).toHaveLength(0);
    expect(viewarea().children).toHaveLength(0);
    probeFails = false;
    shell.actions.run('file.reload');
    await until(() => csv.views.length > 0, '重载后表格应挂上');
    expect(viewarea().children).toHaveLength(1);
  });

  it('表格挂载被拒（记录读取失败）→ 提示并撤掉包装层与视图，不留空壳；重载后可恢复', async () => {
    csv.failNextMount = new Error('csv_records failed');
    await start('C:\\a.csv');
    await until(() => shell.flash.mock.calls.length > 0, '应提示打开失败');
    expect(shell.flash).toHaveBeenCalledWith(tf('err.openFail', 'csv_records failed'));
    expect(required(csv.views.at(-1)).destroyed).toBe(true);
    expect(viewarea().children).toHaveLength(0);
    csv.failNextMount = null;
    shell.actions.run('file.reload');
    await until(() => csv.views.length > 1 && !required(csv.views.at(-1)).destroyed, '重载后表格应重新挂上');
    expect(viewarea().children).toHaveLength(1);
  });
});

describe('xlsx 公式开关的原地重挂', () => {
  // 回归锁：修前公式动作直接调 ctx.mountView，不经过调用方的 destroyView，旧表格留在视图区里叠加——
  // 每切换一次就多一张表（真机门禁 gate-office-smoke 第二次切换后仍能读到 =B1*2 就是这个原因）。
  it('每次切换都先拆后挂：旧表格销毁，视图区始终只有一张表', async () => {
    vi.mocked(xlsxOpen).mockResolvedValue({ sheets: [{ name: '首表', rows: 2 }], truncated: false } as never);
    await start('C:\\book.xlsx');
    await until(() => csv.views.length > 0, '表格应挂上');
    expect(viewarea().children).toHaveLength(1);
    const first = required(csv.views.at(-1));
    shell.actions.run('tbxlsx.formula');
    await until(() => csv.views.length > 1, '切换公式口径后应重挂');
    expect(first.destroyed).toBe(true);
    expect(viewarea().children).toHaveLength(1);
    const second = required(csv.views.at(-1));
    shell.actions.run('tbxlsx.formula');
    await until(() => csv.views.length > 2, '切回显示值后应再次重挂');
    expect(second.destroyed).toBe(true);
    expect(viewarea().children).toHaveLength(1);
  });
});

describe('S02-4：docx 富预览的视图绑定', () => {  it('加载后返回真实构造器，挂载实例与模块一致，切走时走 destroy()', async () => {
    await start('C:\\doc.docx');
    await until(() => rich.views.length > 0, '富预览应挂上');
    const vm = await import('../src/shell/view-modules');
    const mod = await import('../src/docx-rich/view');
    const loaded = await vm.loadRichDocx();
    expect(loaded.RichDocxView).toBe(mod.RichDocxView);
    const view = required(rich.views.at(-1));
    expect(view).toBeInstanceOf(loaded.RichDocxView);
    shell.cli(['C:\\b.txt']);
    await until(() => view.destroyed, '切走时应调用 destroy()');
    expect(view.host.isConnected).toBe(false);
  });

  it('视图种类由 none 更正为 rich，不翻转任何按视图种类启用的动作', () => {
    const capabilities: ViewCapability[] = ['edit', 'sourceEdit', 'find', 'replace', 'goto', 'save', 'format'];
    for (const capability of capabilities) {
      expect(hasViewCapability('rich', capability)).toBe(hasViewCapability('none', capability));
    }
    // 分页文档右轨是新增能力（选页小地图），不是把既有动作翻转。
    expect(hasViewCapability('rich', 'minimap')).toBe(true);
  });
});

// 这两条会重置模块注册表（取一份干净的 view-modules），放在最后；不启动壳层，避免遗留真实计时器。
describe('S02-5 / S02-6：懒加载绑定的失败处理', () => {
  it('S02-5：伴生绑定加载失败不再被静默吞掉——记日志并提示', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.doMock('../src/markdown-view/mdformat', () => { throw new Error('mdformat chunk missing'); });
    vi.resetModules();
    try {
      // resetModules 后拿到的模块实例带全新空 DICTS：先用同一实例把语种词典预载，
      // 再导入被测模块、再用同一实例取文案——断言的是实际译文而非顶层旧实例的缓存值。
      const i18n = await import('../src/common/i18n');
      await i18n.preloadAllLangs();
      const fresh = await import('../src/shell/view-modules');
      await fresh.loadEdit(); // 主模块照常就位（伴生失败不阻塞挂载）
      await until(() => warn.mock.calls.length > 0, '伴生失败应记日志');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('mdformat'), expect.anything());
      expect(shell.flash).toHaveBeenCalledWith(i18n.t('msg.editorCompanionsFailed'));
    } finally {
      vi.doUnmock('../src/markdown-view/mdformat');
      warn.mockRestore();
    }
  });

  it.each([
    ['ensureImagehost', '../src/markdown-view/imagehost',
      { clipboardImageOf: () => null, mimeOfPath: () => 'image/png', bytesToBase64: () => '' },
      (fresh: typeof import('../src/shell/view-modules'), mod: { mimeOfPath: (p: string) => string }) => fresh.viewModules.mimeOfPath('a.png') === mod.mimeOfPath('a.png') && fresh.viewModules.mimeOfPath('a.png') === 'image/png'],
    ['loadTextView', '../src/text-view/view',
      { TextView: class TextView {} },
      // 与替身导出的构造器比较身份：`typeof === 'function'` 连「漏回填、留占位」都放不过
      async (fresh: typeof import('../src/shell/view-modules'), mod: { TextView: unknown }) => (await fresh.loadTextView()).TextView === mod.TextView],
    ['loadImage', '../src/image-view/view',
      { ImageView: class ImageView {} },
      async (fresh: typeof import('../src/shell/view-modules'), mod: { ImageView: unknown }) => (await fresh.loadImage()).ImageView === mod.ImageView],
  ] as const)('S02-6：%s 加载失败不缓存——下一次使用重试', async (loader, path, exports, bound) => {
    vi.doMock(path, () => { throw new Error('chunk load failed'); });
    vi.resetModules();
    try {
      const fresh = await import('../src/shell/view-modules');
      // 抛错的 mock 工厂会被 vitest 包一层自身错误：这里只断言「加载失败」这一事实
      await expect(fresh[loader]()).rejects.toThrow();
      vi.doMock(path, () => exports);
      // 修前：缓存的仍是那份 rejected Promise，第二次照旧失败、绑定永不回填，直到重启
      await fresh[loader]();
      expect(await bound(fresh, exports as never)).toBe(true);
    } finally {
      vi.doUnmock(path);
    }
  });
});
