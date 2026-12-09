// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const ipc = vi.hoisted(() => ({
  fileStat: vi.fn(async () => ({ len: 32, modifiedMs: 1, isDir: false })),
  zassetUrl: vi.fn((path: string) => `http://zasset.localhost/${encodeURIComponent(path)}`),
  docxOpen: vi.fn(async () => ({ paraCount: 1, totalChars: 2, truncated: false, revisions: false })),
  docxRevisionReport: vi.fn(async () => ({ records: [], total: 0, truncated: false })),
}));

vi.mock('../src/common/ipc', () => ipc);
vi.mock('docx-preview', () => ({
  renderAsync: async (_data: ArrayBuffer, body: HTMLElement) => {
    body.innerHTML = '<div class="docx-wrapper"><section class="docx"><p>正文</p><img class="docx-img" alt="" style="filter:invert(1);mix-blend-mode:difference"></section></div>';
  },
}));

import { RichDocxView } from '../src/docx-rich/view';

const PATH = 'C:\\docs\\paper.docx';

function host(): HTMLElement {
  const el = document.createElement('div');
  document.body.append(el);
  return el;
}

async function mounted(revisions = false): Promise<{ view: RichDocxView; root: HTMLElement }> {
  ipc.docxOpen.mockResolvedValue({ paraCount: 1, totalChars: 2, truncated: false, revisions });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
  const root = host();
  const view = new RichDocxView(root, PATH, vi.fn());
  await view.mount();
  return { view, root };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('Word 纸张与修订', () => {
  it('纸张切换只改纸面类，并清掉图片滤镜', async () => {
    const { view, root } = await mounted(false);
    const pages = root.querySelector('.docx-rich-pages')!;
    expect(pages.classList.contains('paper-theme')).toBe(true);
    view.setPaper('white');
    expect(pages.classList.contains('paper-white')).toBe(true);
    expect(pages.classList.contains('paper-theme')).toBe(false);
    view.setPaper('theme');
    expect(pages.classList.contains('paper-theme')).toBe(true);
    const img = root.querySelector('img') as HTMLImageElement;
    expect(img.style.filter).toBe('');
    expect(img.style.mixBlendMode).toBe('');
    const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/styles.css'), 'utf8');
    for (const rule of css.split('}')) {
      const [selector, body] = rule.split('{');
      if (!selector || !body || !/docx/i.test(selector) || !/img/i.test(selector)) continue;
      expect(body).not.toMatch(/filter\s*:/);
      expect(body).not.toMatch(/mix-blend-mode\s*:/);
    }
  });

  it('无修订时不出现徽章和入口', async () => {
    const { root } = await mounted(false);
    expect(root.querySelector('.docx-rev-badge')).toBeNull();
    expect(root.querySelector('.docx-rev-open')).toBeNull();
    expect(root.querySelector('.docx-rev-drawer')).toBeNull();
    expect(ipc.docxRevisionReport).not.toHaveBeenCalled();
  });

  it('有修订时列出作者、时间和增删文本，关闭后抽屉带 closed', async () => {
    ipc.docxRevisionReport.mockResolvedValue({
      records: [
        { kind: 'ins', author: '甲', date: '2026-08-01T10:00:00Z', text: '插入一句' },
        { kind: 'del', author: '乙', date: '2026-08-02T11:00:00Z', text: '删去一句' },
      ],
      total: 2,
      truncated: false,
    });
    const { view, root } = await mounted(true);
    expect(root.querySelector('.docx-rev-badge')?.textContent).toBe('含修订记录');
    const open = root.querySelector('.docx-rev-open') as HTMLButtonElement;
    expect(open).toBeTruthy();
    await vi.waitFor(() => expect(open.textContent).toBe('查看修订明细 (2)'));
    expect(root.querySelector('.docx-rev-drawer')?.classList.contains('closed')).toBe(true);
    open.click();
    await vi.waitFor(() => expect(root.querySelector('.docx-rev-author')?.textContent).toBe('甲'));
    expect(ipc.docxRevisionReport).toHaveBeenCalledWith(PATH);
    expect(root.querySelector('.docx-rev-drawer')?.classList.contains('closed')).toBe(false);
    expect(root.querySelector('.docx-rev-date')?.textContent).toContain('2026-08-01');
    expect(root.textContent).toContain('插入一句');
    expect(root.textContent).toContain('删除');
    expect(root.textContent).toContain('删去一句');
    expect(open.textContent).toBe('查看修订明细 (2)');
    view.toggleRevisions(false);
    expect(root.querySelector('.docx-rev-drawer')?.classList.contains('closed')).toBe(true);
    expect(root.querySelector('.docx-rich-pages p')?.textContent).toBe('正文');
  });

  it('修订报告失败时说明原因，阅读内容仍在', async () => {
    ipc.docxRevisionReport.mockRejectedValue(new Error('DOCX_REVISION_LIMIT:10000'));
    const fallback = vi.fn();
    ipc.docxOpen.mockResolvedValue({ paraCount: 1, totalChars: 2, truncated: false, revisions: true });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
    const root = host();
    const view = new RichDocxView(root, PATH, fallback);
    await view.mount();
    view.toggleRevisions(true);
    await vi.waitFor(() => expect(root.querySelector('.docx-rev-error')).toBeTruthy());
    expect(root.querySelector('.docx-rev-error')?.textContent).toContain('DOCX_REVISION_LIMIT:10000');
    expect(root.querySelector('.docx-rich-pages')?.textContent).toContain('正文');
    expect(fallback).not.toHaveBeenCalled();
  });
});
