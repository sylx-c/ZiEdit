// 标题视觉契约回归测试——旧渲染管线退役后的迁移版，载体换成统一 PM 面。
// 契约（data-model.md §3 标题视觉状态）：阅读态标题前不得有常驻灰块 / 竖线 / 阴影；标题与正文同一左缘；
// 标题 DOM 只有语义 h1..h6（无装饰性包装）；标题序列化后再解析仍是同样的大纲输入。
// jsdom 不加载外部 CSS，装饰断言按仓库既有口径落在 pm/styles.css 规则文本与 PM DOM 上。
// @vitest-environment jsdom
import { readGlobalStyles } from './styles-source';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { markdownSchema as schema } from '../src/markdown-view/pm/schema';
import { parseMarkdown } from '../src/markdown-view/pm/markdown-parser';
import { serializeMarkdown } from '../src/markdown-view/pm/markdown-writer';
import { markdownHeadings } from '../src/markdown-view/pm/navigation';

const css = readFileSync(resolve(__dirname, '../src/markdown-view/pm/styles.css'), 'utf8');
const views: EditorView[] = [];
afterEach(() => { views.splice(0).forEach(view => { view.destroy(); }); document.body.replaceChildren(); });

/** 典型标题语料（承接旧 HEADING_CASES 的常用子集）：ATX 六级、Setext、引用/列表内标题、含链接与行内代码的标题、同名标题。 */
const HEADING_CASES: Array<{ name: string; doc: string; expected: Array<{ level: number; text: string }> }> = [
  { name: 'ATX 六级', doc: '# 一\n## 二\n### 三\n#### 四\n##### 五\n###### 六\n', expected: [{ level: 1, text: '一' }, { level: 2, text: '二' }, { level: 3, text: '三' }, { level: 4, text: '四' }, { level: 5, text: '五' }, { level: 6, text: '六' }] },
  { name: 'Setext', doc: '标题\n=====\n\n副题\n---\n', expected: [{ level: 1, text: '标题' }, { level: 2, text: '副题' }] },
  { name: '引用与列表内', doc: '> ## 引用标题\n\n- ### 列表标题\n', expected: [{ level: 2, text: '引用标题' }, { level: 3, text: '列表标题' }] },
  { name: '含链接与行内代码', doc: '# 参考 [链接](https://example.com) 与 `code`\n', expected: [{ level: 1, text: '参考 链接 与 code' }] },
  { name: '围栏内伪标题', doc: '# 真\n\n```md\n# 伪\n```\n', expected: [{ level: 1, text: '真' }] },
];

function mount(doc: string): EditorView {
  const host = document.createElement('div');
  document.body.append(host);
  const view = new EditorView(host, { state: EditorState.create({ schema, doc: parseMarkdown(doc) }) });
  views.push(view);
  return view;
}

describe('统一 PM 面标题无错误装饰（004 FR-005/FR-006）', () => {
  it.each(HEADING_CASES)('$name：DOM 只有语义 h1..h6，层级与大纲输入一致', ({ doc, expected }) => {
    const view = mount(doc);
    const dom = [...view.dom.querySelectorAll('h1,h2,h3,h4,h5,h6')].map(el => [Number(el.tagName[1]), el.textContent]);
    expect(dom).toEqual(expected.map(h => [h.level, h.text]));
    expect(view.dom.querySelector('.md-heading, .mdir-h1, [data-heading-gutter]')).toBeNull(); // 无装饰性包装
    expect(markdownHeadings(view.state.doc).map(h => ({ level: h.level, text: h.text }))).toEqual(expected);
    // 序列化后再解析，大纲输入不变
    expect(markdownHeadings(parseMarkdown(serializeMarkdown(view.state.doc))).map(h => ({ level: h.level, text: h.text }))).toEqual(expected);
  });

  it('pm/styles.css：标题不定义 ::before 常驻灰块 / 竖线 / 阴影，标题与正文同一左缘（无留白栏缩进）', () => {
    expect(css).not.toMatch(/\.md-prose[^{]*h[1-6][^{]*::before\s*\{/);
    expect(css).not.toMatch(/\.md-prose[^{]*h[1-6][^{]*\{[^}]*box-shadow/);
    expect(css).not.toMatch(/\.md-prose[^{]*:is\(h1,h2,h3,h4,h5,h6\)\{[^}]*padding-left/);
    expect(css).toMatch(/\.md-prose :is\(h1,h2,h3,h4,h5,h6\)\{font-weight:600;line-height:1\.3/);
  });

  it('旧 IR / 静态预览的标题装饰规则（留白栏井号、闪示动画）已随管线退役', () => {
    const shell = readGlobalStyles();
    for (const gone of ['mdir-h', 'mdir-marks-on', 'mdir-flash-kf', '--mdir-head-gutter']) expect(shell).not.toContain(gone);
  });
});
