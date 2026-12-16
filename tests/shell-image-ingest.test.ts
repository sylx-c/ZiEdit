// @vitest-environment jsdom
// 006-r4 审查修复的回归锁（壳层图片入稿 image-ingest）：
// - S06-1：PM 面图片入稿——等待判决 / 上传 / 落盘期间文档或视图有变时，结果不得静默丢弃（上传已成功、
//   文件已落盘）。修前守卫不通过直接 return：文档里没有图片、状态栏没有提示，用户以为粘贴失败再去传一遍。
// - S06-2：ingestImageBytes 内部的拒绝（含 try 外的模块加载）必须落成提示——调用方一律 void 掉返回的 Promise。
import { required } from './required';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const clipboard = vi.hoisted(() => ({ write: vi.fn(async () => undefined) }));
const flash = vi.hoisted(() => vi.fn());
const ipc = vi.hoisted(() => ({ fileStat: vi.fn(), imageWrite: vi.fn(), s3PutObject: vi.fn(), s3GetImage: vi.fn() }));

vi.mock('../src/common/clipboard', () => ({ writeClipboardText: clipboard.write, writeClipboardTextChecked: vi.fn(async () => true) }));
vi.mock('../src/shell/chrome', () => ({ flash, overlayDialog: vi.fn() }));
vi.mock('../src/common/ipc', () => ({
  fileStat: ipc.fileStat, imageWrite: ipc.imageWrite, s3PutObject: ipc.s3PutObject, s3GetImage: ipc.s3GetImage,
  fontRead: vi.fn(async () => ''), zassetAllow: vi.fn(async () => undefined), zassetUrl: (p: string) => p,
}));

import * as imagehost from '../src/markdown-view/imagehost';
import { createImageIngest, type ImageIngestCtx } from '../src/shell/image-ingest';
import { MarkdownKernel } from '../src/markdown-view/pm/kernel';
import { parseMarkdown } from '../src/markdown-view/pm/markdown-parser';
import { writeMarkdown } from '../src/markdown-view/pm/markdown-writer';
import type { EditorView } from 'prosemirror-view';
import type { TabState } from '../src/common/ipc';
import { t, tf } from '../src/common/i18n';

const DOC = 'C:\\docs\\doc.md';
const TAB = { path: DOC, route: 'text', language: 'Markdown' } as TabState;
const SOURCE = { bytes: new Uint8Array([1, 2, 3]), mime: 'image/png', name: 'shot.png' };

/** 真实 PM 内核挂到 jsdom：图片节点、硬换行与事务都走真实 schema。 */
function mountKernel(): { kernel: MarkdownKernel; view: EditorView } {
  const host = document.createElement('div');
  document.body.append(host);
  const kernel = new MarkdownKernel({ mode: 'wysiwyg', source: 'hello', doc: parseMarkdown('hello'), write: writeMarkdown });
  return { kernel, view: kernel.mount(host) };
}

import { ViewActivity } from '../src/shell/view-lifecycle';

function build(ctx: Partial<Record<keyof ImageIngestCtx, unknown>>, mod: Record<string, unknown> = {}) {
  return createImageIngest({
    state: { currentMarkdown: { path: DOC, kernel }, settings: { readOnlyMode: false }, uploadActive: 0 },
    docs: { store: { get: () => ({ path: DOC }), isCurrent: () => true }, ihEnabled: () => true },
    ensureImagehost: async () => ({ ...imagehost, localImageName: async () => 'abc123.png', ...mod }),
    bytesToBase64: () => '',
    chrome: { renderStatus: () => {} }, mimeOfPath: () => 'image/png',
    ...ctx,
  } as unknown as ImageIngestCtx);
}

let kernel: MarkdownKernel;
let view: EditorView;
const imageCount = (): number => {
  let count = 0;
  view.state.doc.descendants(node => { if (node.type === view.state.schema.nodes.image) count++; });
  return count;
};
/** 让微任务跑到上传 / 落盘挂在闸上为止 */
const waitGate = async (ready: () => boolean) => { for (let i = 0; i < 40 && !ready(); i++) await Promise.resolve(); };

beforeEach(() => {
  ({ kernel, view } = mountKernel());
  ipc.imageWrite.mockResolvedValue(undefined);
  ipc.fileStat.mockRejectedValue(new Error('NOT_FOUND'));
});
afterEach(() => {
  kernel.destroy();
  document.body.replaceChildren();
  vi.clearAllMocks();
});

describe('S06-1：PM 面图片入稿，等待期间文档或视图有变', () => {
  it('对照：文档未变时照常插入图片节点（单事务）', async () => {
    const ingest = build({}, {
      imageIngestPlan: () => 'upload',
      imageHostConfigOf: () => ({ cfg: { publicBaseUrl: 'https://cdn.x' }, missing: [] }),
      createUploader: () => ({ upload: async () => ({ url: 'https://cdn.x/abc123.png' }) }),
    });
    await ingest.ingestPmImageSources(TAB, view, [SOURCE]);
    expect(imageCount()).toBe(1);
    expect(clipboard.write).not.toHaveBeenCalled();
    expect(flash).not.toHaveBeenCalledWith(expect.stringContaining(t('ih.insertAbortedUrl')));
  });

  it('上传成功但期间有输入：不插入、不追写新位置；地址进剪贴板并提示未插入', async () => {
    let release: (() => void) | undefined;
    const ingest = build({}, {
      imageIngestPlan: () => 'upload',
      imageHostConfigOf: () => ({ cfg: { publicBaseUrl: 'https://cdn.x' }, missing: [] }),
      createUploader: () => ({ upload: () => new Promise(resolve => { release = () => resolve({ url: 'https://cdn.x/abc123.png' }); }) }),
    });
    const done = ingest.ingestPmImageSources(TAB, view, [SOURCE]);
    await waitGate(() => required(!!release));
    expect(release).toBeTypeOf('function'); // 上传在途
    view.dispatch(view.state.tr.insertText('x', 1)); // 期间用户敲了一个字符
    required(release)();
    await done;
    expect(view.state.doc.textContent).toBe('xhello');
    expect(imageCount()).toBe(0);
    expect(clipboard.write).toHaveBeenCalledWith('https://cdn.x/abc123.png');
    expect(flash).toHaveBeenCalledWith(tf('ih.insertAbortedUrl', 'https://cdn.x/abc123.png'));
  });

  it('本地保存成功但期间视图已切走：不插入，提示图片已保存到的位置', async () => {
    let release: (() => void) | undefined;
    ipc.imageWrite.mockImplementation(() => new Promise(resolve => { release = () => resolve(undefined); }));
    const ingest = build({}, { imageIngestPlan: () => 'local' });
    const done = ingest.ingestPmImageSources(TAB, view, [SOURCE]);
    await waitGate(() => required(!!release));
    expect(release).toBeTypeOf('function'); // 落盘在途
    kernel.setReadOnly(true); // 期间文档转为只读：不再适合落笔
    required(release)();
    await done;
    expect(imageCount()).toBe(0);
    expect(ipc.imageWrite).toHaveBeenCalledOnce(); // 文件确实写成功了
    expect(flash).toHaveBeenCalledWith(tf('ih.insertAbortedLocal', 'assets/abc123.png'));
    expect(clipboard.write).not.toHaveBeenCalled();
  });
});

describe('S06-2：ingestImageBytes 的拒绝落成提示（调用方一律 void 掉 Promise）', () => {
  class EditView {
    view = { state: { selection: { main: { from: 0, to: 0 } } } };
    dispatch() {}
  }
  const base = {
    bytesToBase64: () => '', chrome: { renderStatus: () => {} }, docs: { ihEnabled: () => true }, mimeOfPath: () => 'image/png',
  };
  function sourceState(currentView = new EditView()) {
    const activity = new ViewActivity(() => 1);
    activity.activate(activity.open({
      instance: currentView, kind: 'edit', tabKey: DOC, epoch: 1,
      providers: { source: currentView as never }, hooks: { release: vi.fn() },
    }));
    return { activeTab: () => TAB, currentView, settings: { readOnlyMode: false }, uploadActive: 0 };
  }

  it('图片模块加载失败（try 之外的拒绝）：不成为未处理拒绝，提示读取失败', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ingest = createImageIngest({ ...base, state: sourceState(), ensureImagehost: async () => { throw new Error('chunk load failed'); } } as unknown as ImageIngestCtx);
      // 修前：函数直接 reject，而调用方（粘贴 / 拖放）都是 void 调用——未处理拒绝且界面无任何提示
      await expect(ingest.ingestImageBytes(TAB, async () => [])).resolves.toBeUndefined();
      expect(flash).toHaveBeenCalledWith(t('ih.readFail'));
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });

  it('判决函数抛错：落成提示，落点跟踪照常释放', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dispatch = vi.fn();
    try {
      const ingest = createImageIngest({
        ...base, state: sourceState(Object.assign(new EditView(), { view: { state: { selection: { main: { from: 0, to: 0 } } }, dispatch } })),
        ensureImagehost: async () => ({ ...imagehost, imageIngestPlan: () => { throw new Error('plan failed'); } }),
      } as unknown as ImageIngestCtx);
      await expect(ingest.ingestImageBytes(TAB, async () => [])).resolves.toBeUndefined();
      expect(flash).toHaveBeenCalledWith(t('ih.readFail'));
      expect(dispatch).toHaveBeenCalledTimes(2); // 挂载落点跟踪一次、释放一次
    } finally {
      warn.mockRestore();
    }
  });
});
