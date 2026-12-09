import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dict, pptxLimitLabel } from '../src/common/i18n';

const read = (rel: string): string => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const banned = ['分屏预览', '即时渲染中的查找会切到源码', 'PDF 纯画布', 'CSV 仅只读', 'Markdown 四种形态', '默认优先预览'];

describe('007 文案与实际能力一致', () => {
  it('判定词不出现在欢迎、帮助和安装包描述', () => {
    const blob = [
      ...Object.values(dict('zh-CN')),
      ...Object.values(dict('en-US')),
      read('src-tauri/tauri.conf.json'),
    ].join('\n');
    for (const word of banned) expect(blob, word).not.toContain(word);
  });

  it('欢迎弹窗覆盖格式、三模式、联网路径和保存目录', () => {
    const zh = dict('zh-CN');
    const joined = `${zh['welcome.p1']} ${zh['welcome.li1']} ${zh['welcome.li4']}`;
    expect(joined).toContain('Word');
    expect(joined).toContain('Excel');
    expect(joined).toContain('演示文稿');
    expect(zh['welcome.p1']).toContain('双文件对比');
    expect(dict('en-US')['welcome.p1']).toContain('compare two files');
    expect(pptxLimitLabel('PPTX_SLIDE_LIMIT:512')).toContain('页数超过 512');
    expect(pptxLimitLabel('PPTX_SLIDE_LIMIT:512')).toContain('PPTX_SLIDE_LIMIT:512');
    expect(dict('en-US')['pptx.limit.slides']).toContain('512');
    expect(zh['help.b.md']).toContain('可解释的 HTML');
    expect(dict('en-US')['help.b.md']).toContain('Interpreted HTML');
    expect(zh['help.b.settings']).toContain('默认保存位置');
    expect(zh['help.b.compare']).toContain('自动折行');
    expect(dict('en-US')['help.b.compare']).toContain('cannot swap sides');
    const docs = ['README.md', 'README.en.md', 'docs/USER-GUIDE.md', 'website/index.html', 'docs/CHANGELOG.md'].map(read).join('\n');
    expect(docs).not.toMatch(/统一和 A\/B|unified and A\/B|A-B 三|A-B views|A-B 三种/);
    expect(docs).toContain('并排与统一视图');
    const changelog = read('docs/CHANGELOG.md');
    expect(changelog).toMatch(/^## 1\.0\.0 - \d{4}-\d{2}-\d{2}$/m);
    expect(changelog).not.toMatch(/批 ?\d|AC-?\d|\bPRD\b|\d{3} 规则|`master`|分屏/);
    expect(joined).toContain('三种模式');
    expect(joined).toContain('图床');
    expect(joined).toContain('远程图片');
    expect(joined).toContain('保存目录');
    expect(read('src-tauri/tauri.conf.json')).toContain('Cross-platform');
  });
});
