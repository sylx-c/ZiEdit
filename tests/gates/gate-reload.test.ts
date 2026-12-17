// 共享量具 reloadApp 的行为契约（假页面 + 假时钟，不开原生窗口）。
// 背景（2026-11-30 实证）：首启慢于 10 秒时（把「打开文件」这一步延后 15 秒即可在真实隔离壳上稳定复现），旧逻辑
// 等不到标签就重载，而启动参数已被首个页面消费——重载后是空会话，无文档可恢复，门禁以挂载超时告负。
import { afterEach, describe, expect, it, vi } from 'vitest';

const load = async () => import('./gate-lib.mjs');

/** 假页面：tabFromMs 之后才有标签（null = 始终没有）；记下第一次看到标签的时刻与每一次 CDP 命令及其相对时刻。 */
function fakeCdp(tabFromMs: number | null) {
  const started = Date.now();
  const sends: { method: string; at: number }[] = [];
  let tabSeenAt: number | null = null;
  return {
    sends,
    tabSeenAt: () => tabSeenAt,
    evaluate: async () => {
      const now = Date.now() - started;
      const hasTab = tabFromMs !== null && now >= tabFromMs;
      if (hasTab && tabSeenAt === null) tabSeenAt = now;
      return hasTab;
    },
    send: async (method: string) => { sends.push({ method, at: Date.now() - started }); },
  };
}

describe('dismissOverlay：原生输入不送达时的设置兜底', () => {
  afterEach(() => vi.useRealTimers());

  function fakeOverlayCdp(closeWorks: boolean) {
    let mask = true, domClicks = 0;
    const sends: string[] = [];
    return {
      sends,
      domClicks: () => domClicks,
      send: async (method: string) => { sends.push(method); },
      evaluate: async (expr: string) => {
        if (expr.includes('ZiEdit-welcomed-v2')) return true;
        if (expr === "!!document.querySelector('.ov-mask')") return mask;
        if (expr === "!!document.querySelector('.menu-item.open')") return false;
        if (expr.includes("masks[masks.length - 1]?.querySelector('.ov-close')")) return { x: 20, y: 20 };
        if (expr.includes("document.querySelector('.ov-mask').getBoundingClientRect()")) return { x: 20, y: 20 };
        if (expr.includes('btn.click()')) { domClicks++; if (closeWorks) mask = false; return closeWorks; }
        throw new Error('unexpected evaluate: ' + expr);
      },
    };
  }

  it('首启欢迎页在标签出现之后才挂上：先等到已欢迎标记再判断，不把「还没来」当成「没有」，也不在它刚挂上时判成关不掉', async () => {
    vi.useFakeTimers();
    const { dismissOverlay } = await load();
    let mask = false, welcomed = false, domClicks = 0;
    const sends: string[] = [];
    const cdp = {
      sends,
      domClicks: () => domClicks,
      send: async (method: string) => { sends.push(method); },
      evaluate: async (expr: string) => {
        if (expr.includes('ZiEdit-welcomed-v2')) return welcomed;
        if (expr === "!!document.querySelector('.ov-mask')") return mask;
        if (expr === "!!document.querySelector('.menu-item.open')") return false;
        if (expr.includes("masks[masks.length - 1]?.querySelector('.ov-close')")) return { x: 20, y: 20 };
        if (expr.includes("document.querySelector('.ov-mask').getBoundingClientRect()")) return { x: 20, y: 20 };
        if (expr.includes('btn.click()')) { domClicks++; mask = false; return true; }
        throw new Error('unexpected evaluate: ' + expr);
      },
    };
    // 工作台挂载后才决定弹欢迎页：标记与遮罩在同一任务里先后落下
    setTimeout(() => { welcomed = true; mask = true; }, 600);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const done = dismissOverlay(cdp);
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(done).resolves.toBe(true);
    expect(mask).toBe(false);
    expect(domClicks).toBe(1);
    warning.mockRestore();
  });

  it('真实鼠标 / Esc 全部不送达：同一个关闭钮的 DOM click 仍能完成设置，并留下明确日志', async () => {
    vi.useFakeTimers();
    const { dismissOverlay } = await load();
    const cdp = fakeOverlayCdp(true);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const done = dismissOverlay(cdp);
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(done).resolves.toBe(true);
    expect(cdp.sends.some(method => method === 'Input.dispatchMouseEvent')).toBe(true);
    expect(cdp.domClicks()).toBe(1);
    expect(warning).toHaveBeenCalledWith(expect.stringMatching(/DOM click/));
    warning.mockRestore();
  });

  it('关闭处理器本身也失效：DOM 兜底不把故障写成成功', async () => {
    vi.useFakeTimers();
    const { dismissOverlay } = await load();
    const cdp = fakeOverlayCdp(false);
    const done = dismissOverlay(cdp);
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(done).resolves.toBe(false);
    expect(cdp.domClicks()).toBeGreaterThan(0);
  });
});

describe('reloadApp：重载前启动文档必须已成为标签', () => {
  afterEach(() => vi.useRealTimers());

  it('标签立刻出现：等会话防抖落盘的固定 5 秒后重载', async () => {
    vi.useFakeTimers();
    const { reloadApp } = await load();
    const cdp = fakeCdp(0);
    const done = reloadApp(cdp);
    await vi.advanceTimersByTimeAsync(20_000);
    await done;
    expect(cdp.tabSeenAt()).toBe(0);
    expect(cdp.sends).toEqual([{ method: 'Page.reload', at: 5000 }]);
  });

  it('首启慢于 10 秒：等到标签出现、再等会话落盘才重载——标签出现之前一条重载命令都不许发', async () => {
    vi.useFakeTimers();
    const { reloadApp } = await load();
    const cdp = fakeCdp(95_000);
    const done = reloadApp(cdp);
    await vi.advanceTimersByTimeAsync(200_000);
    await done;
    expect(cdp.tabSeenAt()).toBe(95_000);
    expect(cdp.sends.length).toBe(1);
    expect(cdp.sends[0]!.method).toBe('Page.reload');
    expect(cdp.sends[0]!.at).toBe(100_000);
  });

  it('首启预算内始终没有标签：不重载，带着原因失败（此时重载只会得到空会话）', async () => {
    vi.useFakeTimers();
    const { reloadApp } = await load();
    const cdp = fakeCdp(null);
    const done = reloadApp(cdp);
    const verdict = done.then(() => 'resolved', (error: Error) => error);
    await vi.advanceTimersByTimeAsync(400_000);
    const outcome = await verdict;
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/启动文档.*标签/);
    expect(cdp.sends).toEqual([]);
  });
});
