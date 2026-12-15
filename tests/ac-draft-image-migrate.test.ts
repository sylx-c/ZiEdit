import { describe, expect, it, vi } from 'vitest';
import { migrateDraftImages } from '../src/markdown-view/draft-image-migrate';

describe('草稿首次保存为 Markdown 时自动搬图至同级 ./assets/', () => {
  it('将指向 pasted-images 的绝对路径（含 URL 编码与 HTML img）搬入 assets/ 并改写为相对路径', async () => {
    const written = new Map<string, string>();
    const existing = new Set<string>(['/mock/notes/assets/dup.png']);
    const md = [
      '# 笔记',
      '![图一](/mock/appdata/dev.ziedit.app/pasted-images/abc123.png)',
      '![重复](/mock/appdata/dev.ziedit.app/pasted-images/dup.png)',
      '<img src="/mock/appdata/dev.ziedit.app/pasted-images/abc123.png" alt="复用">',
      '![外链](https://example.com/a.png)',
      '![已相对](assets/keep.png)',
    ].join('\n');

    const res = await migrateDraftImages(md, '/mock/notes/demo.md', {
      defaultImageDir: async () => '/mock/appdata/dev.ziedit.app/pasted-images',
      exists: async p => existing.has(p) || written.has(p),
      readBase64: async p => `B64(${p})`,
      writeBase64: async (p, b64) => { written.set(p, b64); },
    });

    expect(res.migrated).toBe(2);
    expect(res.created).toEqual(['/mock/notes/assets/abc123.png', '/mock/notes/assets/dup-1.png']);
    expect(written.get('/mock/notes/assets/abc123.png')).toBe('B64(/mock/appdata/dev.ziedit.app/pasted-images/abc123.png)');
    expect(written.get('/mock/notes/assets/dup-1.png')).toBe('B64(/mock/appdata/dev.ziedit.app/pasted-images/dup.png)');
    expect(res.content).toContain('![图一](assets/abc123.png)');
    expect(res.content).toContain('![重复](assets/dup-1.png)');
    expect(res.content).toContain('<img src="assets/abc123.png" alt="复用">');
    expect(res.content).toContain('![外链](https://example.com/a.png)');
    expect(res.content).toContain('![已相对](assets/keep.png)');
  });

  it('单张图片缺失或读取失败时不中断保存，保留原引用', async () => {
    const writeBase64 = vi.fn(async () => undefined);
    const md = '![丢了](/mock/cfg/pasted-images/missing.png)';
    const res = await migrateDraftImages(md, '/mock/notes/demo.md', {
      defaultImageDir: async () => '/mock/cfg/pasted-images',
      exists: async () => false,
      readBase64: async () => { throw new Error('ENOENT'); },
      writeBase64,
    });
    expect(res.migrated).toBe(0);
    expect(res.content).toBe(md);
    expect(writeBase64).not.toHaveBeenCalled();
  });

  it('只改写真正的图片目标地址：围栏代码/行内代码/正文/普通链接里的同路径文本保持原样', async () => {
    const written = new Map<string, string>();
    const path = '/mock/cfg/pasted-images/pic.png';
    const md = [
      '# 笔记',
      '```text',
      `围栏代码里只是普通文本 ${path}`,
      '```',
      `行内代码 \`${path}\` 不动；正文提到 ${path} 也不动`,
      `前缀 ${path}.bak 也不动`,
      `[普通链接](${path}) 保持原样`,
      `![图](<${path}?v=2&x=1>)`,
    ].join('\n');

    const res = await migrateDraftImages(md, '/mock/notes/demo.md', {
      defaultImageDir: async () => '/mock/cfg/pasted-images',
      exists: async () => false,
      readBase64: async p => `B64(${p})`,
      writeBase64: async (p, b64) => { written.set(p, b64); },
    });

    expect(res.migrated).toBe(1);
    expect(res.created).toEqual(['/mock/notes/assets/pic.png']);
    expect([...written.keys()]).toEqual(['/mock/notes/assets/pic.png']);
    expect(res.content).toBe([
      '# 笔记',
      '```text',
      `围栏代码里只是普通文本 ${path}`,
      '```',
      `行内代码 \`${path}\` 不动；正文提到 ${path} 也不动`,
      `前缀 ${path}.bak 也不动`,
      `[普通链接](${path}) 保持原样`,
      '![图](<assets/pic.png?v=2&x=1>)',
    ].join('\n'));
  });

  it('括号配平的目标地址与可选标题：a(1).png 不再被截断', async () => {
    const written = new Map<string, string>();
    const md = [
      '![带括号](/mock/cfg/pasted-images/a(1).png)',
      '![带标题](/mock/cfg/pasted-images/b.png "标题 (v2)")',
    ].join('\n');

    const res = await migrateDraftImages(md, '/mock/notes/demo.md', {
      defaultImageDir: async () => '/mock/cfg/pasted-images',
      exists: async () => false,
      readBase64: async p => `B64(${p})`,
      writeBase64: async (p, b64) => { written.set(p, b64); },
    });

    expect(res.migrated).toBe(2);
    expect([...written.keys()].sort()).toEqual(['/mock/notes/assets/a(1).png', '/mock/notes/assets/b.png']);
    expect(res.content).toBe([
      '![带括号](assets/a(1).png)',
      '![带标题](assets/b.png "标题 (v2)")',
    ].join('\n'));
  });

  it('无扩展名或以点结尾的文件名冲突时追加 -N 后缀，冲突循环必然终止', async () => {
    const written = new Map<string, string>();
    const existing = new Set(['/mock/notes/assets/README', '/mock/notes/assets/shot.']);
    const md = [
      '![说明](/mock/cfg/pasted-images/README)',
      '![截图](/mock/cfg/pasted-images/shot.)',
    ].join('\n');

    const res = await migrateDraftImages(md, '/mock/notes/demo.md', {
      defaultImageDir: async () => '/mock/cfg/pasted-images',
      exists: async p => existing.has(p) || written.has(p),
      readBase64: async p => `B64(${p})`,
      writeBase64: async (p, b64) => { written.set(p, b64); },
    });

    expect(res.migrated).toBe(2);
    expect(res.created).toEqual(['/mock/notes/assets/README-1', '/mock/notes/assets/shot.-1']);
    expect(res.content).toBe('![说明](assets/README-1)\n![截图](assets/shot.-1)');
  });
});
