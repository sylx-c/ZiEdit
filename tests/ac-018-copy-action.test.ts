// @vitest-environment jsdom
// 渲染预览里的 Ctrl+C（壳层动作 edit.copy，009 A 阶段）：阅读面在场时由阅读面给「复制选区」的文本——
// 视口窗口外的块不在页面里，跨窗口的选区要取文档模型（页面选区会缺一段）；阅读面不在场时照旧取页面选区。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createActionRegistry, type ActionRegistryCtx } from '../src/shell/action-registry';
import * as clipboard from '../src/common/clipboard';
import { setClipboardWriteSink, writeClipboardText, writeClipboardTextChecked } from '../src/common/clipboard';

afterEach(() => { setClipboardWriteSink(undefined); vi.restoreAllMocks(); });

/** 注册表创建时会读 ctx 的一批成员（文档会话、侧栏元素……），与复制无关：没有显式给出的成员一律给一个「什么都行」的替身。 */
function anything(): object {
  // 符号属性不给替身：instanceof 走默认判定（替身若应答 Symbol.hasInstance，什么值都会被当成它的实例）
  return new Proxy(function stub() { /* 调用也返回替身 */ }, {
    get: (_target, key) => (typeof key === 'symbol' || key === 'then' ? undefined : anything()),
    apply: () => anything(),
    construct: () => anything(),
  });
}

function setup(currentMarkdown: { path: string; copySelectionText: () => string } | undefined, activePath = 'C:\\doc.md') {
  const tab = { path: activePath, route: 'text', language: 'Markdown' };
  const given: Record<string, unknown> = {
    activeTab: () => tab, currentView: null, currentMarkdown, settings: { readOnlyMode: false }, activity: { current: null },
    tabLock: new Set<string>(), modeLock: new Map(), fileSizes: new Map(), modeOf: () => 'md', withEdit: vi.fn(),
  };
  const ctx = new Proxy({
    ...given, state: given, chrome: given, docs: { store: { sizes: given.fileSizes } },
  } as Record<string, unknown>, { get: (target, key) => (key in target ? target[key as string] : anything()) }) as unknown as ActionRegistryCtx;
  return createActionRegistry(ctx).reg;
}

const pageSelection = (text: string): void => {
  vi.spyOn(document, 'getSelection').mockReturnValue({ toString: () => text } as unknown as Selection);
};

describe('渲染预览的 Ctrl+C', () => {
  it('阅读面在场：复制的是阅读面给的选区文本（跨窗口的选区取文档模型，不缺中间的段）', async () => {
    const write = vi.spyOn(clipboard, 'writeClipboardText').mockResolvedValue(undefined);
    pageSelection('PAGE');
    const reg = setup({ path: 'C:\\doc.md', copySelectionText: () => 'MODEL\n\nTEXT' });
    expect(reg.dispatch(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true }))).toBe(true);
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith('MODEL\n\nTEXT'));
  });

  it('阅读面不属于当前标签（别的标签留下的引用）：照旧取页面选区', async () => {
    const write = vi.spyOn(clipboard, 'writeClipboardText').mockResolvedValue(undefined);
    pageSelection('PAGE');
    const reg = setup({ path: 'C:\\other.md', copySelectionText: () => 'MODEL' });
    expect(reg.dispatch(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true }))).toBe(true);
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith('PAGE'));
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('没有阅读面（源码 / CSV 等查看态）：照旧取页面选区', async () => {
    const write = vi.spyOn(clipboard, 'writeClipboardText').mockResolvedValue(undefined);
    pageSelection('PAGE');
    const reg = setup(undefined);
    expect(reg.dispatch(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true }))).toBe(true);
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith('PAGE'));
  });
});

describe('写剪贴板的替身（原生验收的测试桥）', () => {
  it('设置后不再写系统剪贴板：文本交给替身、结果由替身回报；清除后恢复原通道', async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    expect(await writeClipboardTextChecked('direct')).toBe(true); // 没有替身：照常写（这里是 Web 回退通道）
    expect(writeText.mock.calls.map(call => call[0])).toEqual(['direct']);
    const sink = vi.fn(async (_text: string) => false);
    setClipboardWriteSink(sink);
    expect(await writeClipboardTextChecked('captured')).toBe(false);
    await writeClipboardText('captured too');
    expect(sink.mock.calls.map(call => call[0])).toEqual(['captured', 'captured too']);
    expect(writeText).toHaveBeenCalledTimes(1);
    setClipboardWriteSink(undefined);
    await writeClipboardText('after');
    expect(writeText.mock.calls.map(call => call[0])).toEqual(['direct', 'after']);
  });
});
