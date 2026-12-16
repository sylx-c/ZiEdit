// @vitest-environment jsdom
// US3 T036 / 007 R1：统一 PM 面的本地图片授权（承接旧 ac-007-links「本地图片授权归属 / 解析」用例，载体从静态渲染器的
// resolveLocalImages 换成壳层 image-ingest.resolvePmImageDisplay + PM 图片 NodeView）。
// 不变量：相对路径以文档目录为基点解析并经精确授权（zassetAllow）后才使用 asset 协议；远程 / data 图原样；
// 禁止 UNC 跨共享访问；草稿没有基点目录——相对图不处理，盘符绝对路径仍授权；授权失败不设置 src 并给出失败状态。
import { required } from './required';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { zassetAllow } from '../src/common/ipc';

vi.mock('../src/common/ipc', () => ({
  zassetUrl: (p: string) => 'http://zasset.localhost/' + encodeURIComponent(p),
  zassetAllow: vi.fn(async () => {}),
}));

import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { createImageIngest, type ImageIngestCtx } from '../src/shell/image-ingest';
import { parseMarkdown } from '../src/markdown-view/pm/markdown-parser';
import { imageNodeViewPlugin } from '../src/markdown-view/pm/nodeviews/image';
import { joinRelPath, localImagePath } from '../src/markdown-view/local-image';
import type { TabState } from '../src/common/ipc';
import { t } from '../src/common/i18n';

const ingest = createImageIngest({ state: { settings: {} } } as unknown as ImageIngestCtx);
const doc: TabState = { path: 'C:\\docs\\dir\\doc.md', route: 'text', language: 'Markdown' } as TabState;
const draft: TabState = { path: 'draft://x', route: 'text', language: 'Markdown' } as TabState;
const views: EditorView[] = [];

beforeEach(() => { vi.mocked(zassetAllow).mockReset().mockResolvedValue(null); });
afterEach(() => { views.splice(0).forEach(view => { view.destroy(); }); document.body.replaceChildren(); });

describe('AC joinRelPath（相对引用解析基点）', () => {
  it('./ 前缀与反斜杠基点；上级目录按实际目标归一', () => {
    expect(joinRelPath('/a/b/', './c/d.md')).toBe('/a/b/c/d.md');
    expect(joinRelPath('C:\\docs', 'img.png')).toBe('C:/docs/img.png');
    expect(joinRelPath('C:/docs/dir', '../pic/a.png')).toBe('C:/docs/pic/a.png');
  });
});

describe('本地图片解析（壳层 resolvePmImageDisplay）', () => {
  it('相对路径经精确授权后使用 asset 协议；远程 / data / asset 图原样；无路径结果为 null', async () => {
    const resolved = await Promise.all([
      ingest.resolvePmImageDisplay(doc, './pic/a.png'), ingest.resolvePmImageDisplay(doc, 'b.jpg'),
      ingest.resolvePmImageDisplay(doc, 'https://cdn.x/y.png'), ingest.resolvePmImageDisplay(doc, 'data:image/png;base64,xx'),
      ingest.resolvePmImageDisplay(doc, 'asset://local/x.png'),
    ]);
    expect(resolved[0]).toBe('http://zasset.localhost/' + encodeURIComponent('C:/docs/dir/pic/a.png'));
    expect(resolved[1]).toContain(encodeURIComponent('C:/docs/dir/b.jpg'));
    expect(resolved.slice(2)).toEqual(['https://cdn.x/y.png', 'data:image/png;base64,xx', 'asset://local/x.png']);
    expect(zassetAllow).toHaveBeenCalledWith('C:/docs/dir/pic/a.png');
    expect(zassetAllow).toHaveBeenCalledWith('C:/docs/dir/b.jpg');
    expect(zassetAllow).toHaveBeenCalledTimes(2); // 远程 / data 图不走授权
  });

  it('解码中文、空格和百分号路径，上级目录按实际目标授权', async () => {
    const src = await ingest.resolvePmImageDisplay(doc, '../%E5%9B%BE%20%E7%89%87/100%25.png');
    expect(zassetAllow).toHaveBeenCalledWith('C:/docs/图 片/100%.png');
    expect(src).toContain(encodeURIComponent('C:/docs/图 片/100%.png'));
  });

  it('授权失败：不产出 asset URL（拒绝交由 NodeView 标记失败），不吞异常', async () => {
    vi.mocked(zassetAllow).mockRejectedValueOnce(new Error('not found'));
    await expect(ingest.resolvePmImageDisplay(doc, 'missing.png')).rejects.toThrow('not found');
  });

  it('无基点目录（草稿）：相对图不处理；盘符绝对路径仍授权；UNC 一律不授权（没有「同共享」可比）', async () => {
    expect(ingest.pmLocalPath(draft, 'a.png')).toBeNull();
    expect(ingest.pmLocalPath(draft, './a.png')).toBeNull();
    expect(ingest.pmLocalPath(draft, 'C:/images/a.png')).toBe('C:/images/a.png');
    expect(ingest.pmLocalPath(draft, 'C:\\images\\a.png')).toBe('C:/images/a.png');
    expect(ingest.pmLocalPath(draft, '\\\\attacker\\share\\a.png')).toBeNull();
    expect(ingest.pmLocalPath(draft, '//attacker/share/a.png')).toBeNull();
    await expect(ingest.resolvePmImageDisplay(draft, 'C:/images/a.png')).resolves.toContain(encodeURIComponent('C:/images/a.png'));
    expect(zassetAllow).toHaveBeenCalledExactlyOnceWith('C:/images/a.png');
  });

  it('文档在 UNC 共享上：同共享相对图授权；跨共享 UNC 不授权（同主机的其它共享同样拒绝，不只比主机名）', async () => {
    const onNas = { path: '\\\\nas\\share\\doc.md', route: 'text', language: 'Markdown' } as TabState;
    expect(ingest.pmLocalPath(onNas, 'ok.png')).toBe('//nas/share/ok.png');
    expect(ingest.pmLocalPath(onNas, '\\\\attacker\\share\\a.png')).toBeNull();
    expect(ingest.pmLocalPath(doc, '\\\\attacker\\share\\a.png')).toBeNull();
    // 同主机、不同共享：修前只比主机名而被放行，能读到其它共享上的文件
    expect(ingest.pmLocalPath(onNas, '\\\\nas\\other\\secret.png')).toBeNull();
    expect(ingest.pmLocalPath(onNas, '%5C%5Cnas%5Cother%5Csecret.png')).toBeNull();
    // 上级引用最多回到本共享根（解析时共享根即根，越不出去）；主机名 / 共享名大小写不敏感
    expect(ingest.pmLocalPath(onNas, '../../../other/x.png')).toBe('//nas/share/other/x.png');
    expect(ingest.pmLocalPath(onNas, '\\\\NAS\\Share\\ok.png')).toBe('//NAS/Share/ok.png');
    await ingest.resolvePmImageDisplay(onNas, 'ok.png');
    expect(zassetAllow).toHaveBeenCalledExactlyOnceWith('//nas/share/ok.png');
  });
});

describe('localImagePath（UNC 同共享判定，纯函数面）', () => {
  const nasDocDir = '\\\\nas\\share\\docs';
  it('只授权同一共享（主机名 + 共享名都相同）；同主机其它共享、跨主机、本地文档引用 UNC 一律拒绝', () => {
    expect(localImagePath('img/a.png', nasDocDir)).toBe('//nas/share/docs/img/a.png');
    expect(localImagePath('\\\\nas\\share\\pic\\a.png', nasDocDir)).toBe('//nas/share/pic/a.png');
    expect(localImagePath('\\\\nas\\other\\a.png', nasDocDir)).toBeNull();
    expect(localImagePath('\\\\other\\share\\a.png', nasDocDir)).toBeNull();
    expect(localImagePath('\\\\nas\\share\\a.png', 'C:\\docs')).toBeNull();
    // 盘符绝对路径不受 UNC 规则限制（与修前一致）
    expect(localImagePath('C:\\images\\a.png', nasDocDir)).toBe('C:/images/a.png');
    expect(localImagePath('a.png', null)).toBeNull();
  });
});

describe('PM 图片 NodeView 的失败状态', () => {
  function mount(resolveImage: (src: string) => string | null | Promise<string | null>) {
    const host = document.createElement('div');
    document.body.append(host);
    const view = new EditorView(host, {
      state: EditorState.create({ doc: parseMarkdown('![alt](missing.png)'), plugins: [imageNodeViewPlugin({ resolveImage })] }),
    });
    views.push(view);
    return view;
  }
  const flush = async (): Promise<void> => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

  it('解析为 null 或授权拒绝：不设置 src，状态格提示加载失败；解析成功才赋 src', async () => {
    const none = mount(() => null);
    expect(required(none.dom.querySelector<HTMLImageElement>('.md-image')).hasAttribute('src')).toBe(false);
    expect(none.dom.textContent).toContain(t('md.image.loadFailed'));
    const rejected = mount(() => Promise.reject(new Error('not found')));
    await flush();
    expect(required(rejected.dom.querySelector<HTMLImageElement>('.md-image')).hasAttribute('src')).toBe(false);
    expect(rejected.dom.textContent).toContain(t('md.image.loadFailed'));
    const ok = mount(() => Promise.resolve('http://zasset.localhost/a.png'));
    await flush();
    expect(required(ok.dom.querySelector<HTMLImageElement>('.md-image')).getAttribute('src')).toBe('http://zasset.localhost/a.png');
    expect(ok.dom.textContent).not.toContain(t('md.image.loadFailed'));
  });
});
