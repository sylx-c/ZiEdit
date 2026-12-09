// US4 T042/T044：同源 .md-prose 排版与六主题令牌回归。
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { shellSource } from './shell-sources';

describe('Markdown reading themes', () => {
  it('uses one tokenized .md-prose entry with the contract typography', () => {
    const css = readFileSync('src/markdown-view/pm/styles.css', 'utf8');
    expect(css).toContain('max-width:var(--md-prose-max,800px)');
    expect(css).toContain('font-size:var(--md-fs-pm,15px)');
    expect(css).toContain('line-height:1.7');
    expect(css).toContain('padding:32px 48px 96px');
    expect(css).toContain('.md-prose a{color:var(--link)');
    for (const type of ['note', 'tip', 'important', 'warning', 'caution']) expect(css).toContain(`[data-callout="${type}"]`);
    expect(css).toContain('.md-code-node');
    expect(css).toContain('.md-front-matter-source');
  });

  it.each(['paper', 'warm', 'classic', 'graphite', 'black', 'pine'])('theme %s provides the shared reading tokens', theme => {
    const css = readFileSync('src/styles.css', 'utf8');
    const match = new RegExp(`\\.th-${theme}\\s*\\{([\\s\\S]*?)\\n\\}`).exec(css);
    expect(match, theme).not.toBeNull();
    for (const token of ['--bg:', '--fg:', '--muted:', '--border:', '--accent:', '--surface-2:']) {
      expect(match![1], `${theme} ${token}`).toContain(token);
    }
  });

  // 回归锁（2026-11-26 真机门禁实证）：.editor-col 曾经被改成两行网格
  // `grid-template-rows: var(--ruler-h, 0px) minmax(0,1fr)`，而 --ruler-h 全工程从未赋值；
  // 视图不使用列标尺时 .ruler/.conflict-slot 都是 display:none、不参与网格布局，.editor-body 被自动
  // 排进第 1 行（0px），#viewarea 高度塌成 0——jsdom 与只看 textContent/offsetParent 的门禁项全看不出来。
  // 锁住：编辑器列必须纵向流，且不得引用未赋值的网格行变量。
  it('editor column keeps a vertical flow (a zero-height view area cannot be caught by jsdom)', () => {
    const css = readFileSync('src/styles.css', 'utf8');
    const rule = /\.editor-col\{([^}]*)\}/.exec(css);
    expect(rule, '.editor-col rule missing').not.toBeNull();
    expect(rule![1]).toContain('flex-direction:column');
    expect(rule![1]).not.toContain('grid-template-rows');
    // 注释里会提到这个变量名（说明来历），按「剥掉注释后的声明/引用」判定
    const declarations = css.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(declarations).not.toContain('--ruler-h');
    // 视口行必须是纵向流里可伸展的那一块
    const body = /\.editor-body\{([^}]*)\}/.exec(css);
    expect(body, '.editor-body rule missing').not.toBeNull();
    expect(body![1]).toContain('flex:1');
    expect(body![1]).toContain('display:flex');
  });
  // 回归锁（2026-11-26 真机核对 R6）：宽表格必须自己横向滚动，不得把主滚动容器撑宽。
  // 修前是 display:table + max-width:100%——display:table 不受 max-width 约束；.tableWrapper 规则从基线起
  // 就存在却从未有代码创建它。008 隐藏了主容器的横向原生滚动条（scrollbar-width 不分轴），
  // 不拦住的话超宽表格右侧不可达。实测最窄窗口下主容器曾多出 1095px。
  it('008：宽表格自身是横向滚动容器，主滚动容器不会被撑宽（research R6 的前提）', () => {
    const css = readFileSync('src/markdown-view/pm/styles.css', 'utf8');
    const rule = /\.md-prose table\{([^}]*)\}/.exec(css);
    expect(rule, '.md-prose table rule missing').not.toBeNull();
    expect(rule![1]).toContain('display:block');
    expect(rule![1]).toContain('overflow-x:auto');
    // 主滚动容器隐藏原生滚动条的前提：它不该出现横向溢出
    const scroll = /\.md-pm-scroll\{[^}]*\}/.exec(css)?.[0] ?? '';
    expect(scroll).toContain('scrollbar-width:none');
  });
  it('exposes the three reading widths and font scale without renderer-specific colors', () => {
    // 壳层拆分（006 T070）：阅读宽度令牌由 app.ts 界面偏好注入，PM 正文字号令牌由 action-registry 的字号动作同步。
    expect(shellSource('app')).toContain("'--md-prose-max'");
    expect(shellSource('action-registry')).toContain("'--md-fs-pm'");
    const css = readFileSync('src/markdown-view/pm/styles.css', 'utf8');
    expect(css).not.toMatch(/\.md-prose[^\n]*#(?:[0-9a-f]{3,8})\b/i);
  });

  it('任务项的复选框是一枚真实的 input，悬挂在列表缩进区、不进项内正文；没有该元素的呈现才退回字形标记', () => {
    // 项内的段落是块级内容（由编辑器渲染在 .md-task-body 里），复选框绝对定位到列表缩进区：与普通项目符号同一列，
    // 不占行内排版。直接挂在 li 上的 ::before 会独占一行（旧实现里复选框与文字分作两行）。
    const rules = readFileSync('src/markdown-view/pm/styles.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(rules).toContain('.md-prose .md-task-check{position:absolute');
    expect(rules).toMatch(/\.md-prose \.md-task-check:checked\{[^}]*background:var\(--accent\)/);
    expect(rules).toContain(`.md-prose [data-task]:not(:has(.md-task-check))>:first-child::before{content:'☐'`);
    expect(rules).toContain(`.md-prose [data-task="checked"]:not(:has(.md-task-check))>:first-child::before{content:'☑'`);
    expect(rules).not.toMatch(/\[data-task[^>]*\]::before/);
  });

  it('008：三档阅读宽度恢复自适应口径，正文栏按外宽（含内边距）限宽（data-model.md §5）', () => {
    // 008 FR-021/022（所有者补充需求）：006 把三档写死成固定像素，窗口越宽两边空隙越大；
    // 恢复原版本登记的「阅读栏自适应限宽」口径——标准档随窗口宽度在 860–1200px 之间变化。
    const app = shellSource('app');
    const apply = app.slice(app.indexOf('function applyUiPreferences'), app.indexOf('const applySavedTheme'));
    expect(apply).toContain("'--md-prose-max'");
    expect(apply).toContain('min(800px, 100%)');
    expect(apply).toContain('clamp(860px, 66vw, 1200px)');
    expect(apply).toContain('min(1400px, 100%)');
    expect(apply).not.toMatch(/\b(640|1040)px\b/);
    // 盒模型：--md-prose-max 表示正文栏的外宽，100% 一支才不会连同内边距一起溢出（V8）
    const prose = readFileSync('src/markdown-view/pm/styles.css', 'utf8').match(/\.md-prose\{([^}]*)\}/)![1]!;
    expect(prose).toContain('box-sizing:border-box');
  });

  it('008：表头配色经两条令牌取值，深色表头与柔和表头各有规则，.md-prose 规则不含十六进制颜色', () => {
    const css = readFileSync('src/markdown-view/pm/styles.css', 'utf8');
    expect(css).toMatch(/--md-table-head-dark:\s*#[0-9a-f]{3,8}/i);
    expect(css).toMatch(/--md-table-head-ink:\s*#[0-9a-f]{3,8}/i);
    // 令牌只在主题层定义，.md-prose 规则只以 var(...) 引用，不写字面颜色
    for (const line of css.split('\n')) {
      if (/^\.md-prose/.test(line)) expect(line).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    }
    // 缺省为柔和表头（主题令牌取值）；带标记类时按表头样式状态切换深色
    expect(css).toMatch(/\.md-prose th\{[^}]*background:var\(--md-table-head-bg\)/);
    expect(css).toMatch(/\.md-table-head-dark \.md-prose th\{[^}]*var\(--md-table-head-dark\)[^}]*var\(--md-table-head-ink\)/);
  });
});
