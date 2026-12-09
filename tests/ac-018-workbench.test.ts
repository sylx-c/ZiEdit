// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPathActions, relativePathFromRoot } from '../src/shell/path-actions';
import { tabDropIndex } from '../src/shell/tab-dnd';
import { ImageView } from '../src/image-view/view';
import { copyImage as nativeCopyImage } from '../src/common/clipboard';

vi.mock('../src/common/clipboard', () => ({ copyImage: vi.fn() }));
afterEach(() => { vi.clearAllMocks(); document.body.replaceChildren(); });

describe('workbench path actions', () => {
  it('copies full/relative paths inside the root and omits relative outside it', async () => {
    expect(relativePathFromRoot('C:\\work', 'C:\\work\\docs\\a.md')).toBe('docs\\a.md');
    expect(relativePathFromRoot('C:\\work', 'C:\\other\\a.md')).toBeNull();
    const writeText = vi.fn(async () => true);
    const inside = createPathActions('C:\\work\\docs\\a.md', { rootPath: 'C:\\work', writeText, onError: vi.fn() });
    expect(inside.map(action => action.id)).toEqual(['copy-full', 'copy-relative', 'reveal']);
    await inside[1]!.run(); expect(writeText).toHaveBeenLastCalledWith('docs\\a.md');
    const outside = createPathActions('C:\\other\\a.md', { rootPath: 'C:\\work', writeText, onError: vi.fn() });
    expect(outside.map(action => action.id)).toEqual(['copy-full', 'reveal']);
  });

  it('makes clipboard and reveal failures visible without claiming success', async () => {
    const onError = vi.fn();
    const actions = createPathActions('C:\\a.md', { writeText: async () => false, reveal: async () => { throw new Error('denied'); }, onError });
    expect(await actions[0]!.run()).toBe(false);
    expect(await actions.at(-1)!.run()).toBe(false);
    expect(onError).toHaveBeenCalledTimes(2);
  });
});

describe('tab drop index', () => {
  it.each([
    [0, 2, true, 1], [0, 2, false, 2], [2, 0, true, 0], [2, 0, false, 1], [1, 3, false, 3],
  ])('source=%i target=%i before=%s → final index %i', (source, target, before, expected) => {
    expect(tabDropIndex(source, target, before, 4)).toBe(expected);
  });
});

describe('ImageView native copy', () => {
  function view(path: string) {
    const host = document.createElement('div'); document.body.append(host);
    const image = new ImageView(host, path);
    const status = document.createElement('span'); const button = document.createElement('button');
    Object.assign(image as unknown as { copyStatus: HTMLSpanElement; copyButton: HTMLButtonElement }, { copyStatus: status, copyButton: button });
    return { image, status, button };
  }

  it('copies the original file and reports success; errors remain visible', async () => {
    const { image, status, button } = view('C:\\a.png');
    vi.mocked(nativeCopyImage).mockResolvedValueOnce({ width: 10, height: 20, format: 'png', flattened: false });
    await expect(image.copyImage()).resolves.toBe(true);
    expect(nativeCopyImage).toHaveBeenCalledWith('C:\\a.png');
    expect(status.textContent).toContain('已复制');
    expect(button.disabled).toBe(false);
    vi.mocked(nativeCopyImage).mockRejectedValueOnce(new Error('CLIPBOARD_WRITE_FAILED'));
    await expect(image.copyImage()).resolves.toBe(false);
    expect(status.textContent).toContain('CLIPBOARD_WRITE_FAILED');
  });

  it('reports GIF flattening and explicitly rejects SVG without an IPC call', async () => {
    const gif = view('C:\\a.gif');
    vi.mocked(nativeCopyImage).mockResolvedValueOnce({ width: 1, height: 1, format: 'gif', flattened: true });
    await gif.image.copyImage(); expect(gif.status.textContent).toContain('静态帧');
    const svg = view('C:\\a.svg');
    vi.mocked(nativeCopyImage).mockClear();
    await expect(svg.image.copyImage()).resolves.toBe(false);
    expect(nativeCopyImage).not.toHaveBeenCalled();
    expect(svg.status.textContent).toContain('SVG');
  });
});
