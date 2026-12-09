// 批 3 启动收口：codemirror chunk 退出首屏静态模块图（源契约回归锁）。
// 唯一启动泄漏曾是 app.ts 静态 import scroll-surface（携 @codemirror syntaxTree/EditorView）。
// 修法：app.ts 仅留类型，运行期 cmScrollSurface 由 edit 懒模块就位时同步取用。
// 构建图结论（本地取证）：首屏静态闭包仅 index/core/markdown-it。
// 本锁防回漂：若有人把 scroll-surface 改回运行期 import，codemirror 重新进入首屏图，此测试红。
import { expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { shellSource, shellSources } from './shell-sources';

const read = (p: string): string => readFileSync(new URL('../' + p, import.meta.url), 'utf8');

it('app.ts 对 scroll-surface 只保留 type-only import（运行期 import 会把 codemirror 拉进首屏静态图）', () => {
  const app = shellSource('app');
  // 逐行匹配：`[^\n]` 约束单行，避免 `.` 跨行把后续任意 import 误判为同一语句。
  const ssImports = [...app.matchAll(/^import[^\n]*from\s+'\.\.\/common\/scroll-surface';[^\n]*$/gm)].map(m => m[0]);
  for (const line of ssImports) expect(line).toMatch(/^import type\b/);
  expect(app).not.toMatch(/^import\s+\{[^\n]*from\s+'\.\.\/common\/scroll-surface'/m);
});

it('ProseMirror 与 CodeMirror 均不进入首屏：PM 内核只经动态 import 加载', () => {
  // 新 Markdown 内核由挂载分支按需加载，源码模式默认路径不解析 PM。
  // 允许 `import type`（编译期擦除）；禁止任何会把 PM 拉进静态模块图的值导入。
  // 壳层拆分（006 T068）后挂载分支在 view-router，且六个拆分模块都被 app.ts 静态引用——
  // 任一壳层模块出现值导入，PM/CM 都会回到首屏静态图，故对全部壳层模块断言。
  // 前瞻先吞掉全部空白再判断是否为 type，避免 `\s+` 只吃一个空格绕过检查。
  for (const src of shellSources()) {
    expect(src).not.toMatch(/^import\s+(?!\s*type\b)[^\n]*from\s+'(\.\.\/markdown-view\/pm|prosemirror-|@codemirror)/m);
  }
  expect(shellSource('view-router')).toContain("await import('../markdown-view/pm/view')");
  // 内核模块自身不静态依赖 CodeMirror：两者是互斥的编辑内核。
  // 只拦真正携带 CM 的模块（@codemirror 包、edit.ts、scroll-surface.ts、minimap.ts）；
  // text-view/findbar.ts 是不依赖 CM 的纯 UI 控件，PM 查找复用它属于合理单向依赖。
  const cmFree = /^import\s+(?!\s*type\b)[^\n]*from\s+'(@codemirror|\.\.\/\.\.\/text-view\/(edit|scroll-surface|minimap|view))/m;
  // 代码块 NodeView（nodeviews/code.ts）在只读阅读面只挂静态 <pre>：CM 子实例（./code-cm）必须保持动态加载
  // rail-adapter（008）：渲染面的右轨适配器只依赖公共契约与用户意图滚动登记，不得引入 CodeMirror 与 text-view/
  for (const file of ['view', 'kernel', 'schema', 'markdown-parser', 'markdown-writer', 'navigation', 'links', 'rail-adapter', 'nodeviews/code']) {
    expect(read(`src/markdown-view/pm/${file}.ts`), file).not.toMatch(cmFree);
  }
  expect(read('src/markdown-view/pm/nodeviews/code.ts')).toContain("import('./code-cm')");
});

it('源码编辑面模块再出口 cmScrollSurface，供其它懒加载方取用（旧 IR 的再出口已随该实现退役）', () => {
  expect(read('src/text-view/edit.ts')).toContain("export { cmScrollSurface } from '../common/scroll-surface';");
  expect(existsSync(new URL('../src/markdown-view/livepreview.ts', import.meta.url))).toBe(false);
});

// 008 决策 019（右轨为界面自带能力）：右轨宿主只从公共契约文件做类型引入，缩略图组件由壳层在运行期引入。
// 公共契约文件零运行时依赖；类型依赖单向——scroll-surface 引用 rail-surface，不得反向（宪法 III 禁止新增循环依赖）。
it('右轨宿主对公共契约只做类型引入，运行期引入缩略图组件；契约类型依赖保持单向', () => {
  const host = shellSource('rail-host');
  expect(host).toMatch(/^import type \{[^}]*\} from '\.\.\/common\/rail-surface';/m);
  expect(host).not.toContain('../common/scroll-surface');
  expect(host).toMatch(/^import \{[^}]*\bMinimap\b[^}]*\} from '\.\.\/text-view\/minimap';/m);
  expect(read('src/common/rail-surface.ts')).not.toMatch(/^import\b/m);
  expect(read('src/common/scroll-surface.ts')).toMatch(/^import type \{[^}]*\} from '\.\/rail-surface';/m);
});

// 008 US5（contracts/rail-host.md §9）：把「右轨是界面自带能力」锁进源码契约——视图不再引用右轨容器，
// 也不自行挂接缩略图；新增文本类视图只需实现 railAdapter()，不实现协议的视图自动没有右轨。
// 否定断言遍历全部模块，肯定断言指明模块（tests/shell-sources.ts 文件头的口径）。
it('视图模块不引用右轨容器、不自行挂接缩略图；渲染面不引入缩略图组件；引用右轨容器标识的壳层模块只有三个', () => {
  const banned = /editorRail|editor-rail|attachMinimap/;
  for (const file of ['view', 'edit']) expect(read(`src/text-view/${file}.ts`), file).not.toMatch(banned);
  const pmModules = readdirSync(new URL('../src/markdown-view/pm', import.meta.url), { recursive: true })
    .map(entry => String(entry).replace(/\\/g, '/'))
    .filter(entry => entry.endsWith('.ts') && !entry.endsWith('.test.ts'));
  expect(pmModules.length).toBeGreaterThan(5);
  for (const file of pmModules) {
    expect(read(`src/markdown-view/pm/${file}`), file).not.toMatch(banned);
    expect(read(`src/markdown-view/pm/${file}`), file).not.toMatch(/^import\s+(?!\s*type\b)[^\n]*text-view\/minimap/m);
  }
  const modules = readdirSync(new URL('../src/shell', import.meta.url)).filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts'));
  const referencing = modules.filter(name => /editorRail|editor-rail/.test(shellSource(name)));
  // 只允许三个：app（骨架归一化）、rail-host（宿主）、ruler（只切换 no-ruler 类）
  for (const name of referencing) expect(['app.ts', 'rail-host.ts', 'ruler.ts'], name).toContain(name);
  expect(referencing).toEqual(expect.arrayContaining(['app.ts', 'ruler.ts']));
  expect(shellSource('app')).toContain("getElementById('editorRail')"); // 骨架归一化
  // ruler 只切换 no-ruler 类，不再写右轨容器的显隐
  const ruler = shellSource('ruler');
  expect(ruler).toContain("getElementById('editorRail')?.classList.toggle('no-ruler'");
  expect(ruler).not.toMatch(/rail\.style\.display/);
  // 开关动作与自动收起只经宿主配置，不再有逐视图分支
  expect(shellSources().join('\n')).not.toMatch(/setMinimapVisible|setMinimapAutoHideShort|attachMinimap|detachMinimap|reattachMinimap|hasMinimap/);
});