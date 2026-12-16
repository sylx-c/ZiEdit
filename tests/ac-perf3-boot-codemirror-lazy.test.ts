// 批 3 启动收口：codemirror chunk 退出首屏静态模块图（源契约回归锁）。
// 唯一启动泄漏曾是 app.ts 静态 import scroll-surface（携 @codemirror syntaxTree/EditorView）。
// 修法：app.ts 仅留类型，运行期 cmScrollSurface 由 edit 懒模块就位时同步取用。
// 构建图结论（本地取证）：首屏静态闭包仅 index/core/markdown-it。
// 本锁防回漂：若有人把 scroll-surface 改回运行期 import，codemirror 重新进入首屏图，此测试红。
import { required } from './required';
import { expect, it } from 'vitest';
import ts from 'typescript';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  expect(shellSource('adapters/text-markdown-adapters')).toContain("import('../../markdown-view/pm/view')");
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
  for (const name of referencing) expect(['app.ts', 'chrome-service.ts', 'rail-host.ts', 'ruler.ts'], name).toContain(name);
  expect(referencing).toEqual(expect.arrayContaining(['app.ts', 'chrome-service.ts', 'ruler.ts']));
  expect(shellSource('app')).toContain("getElementById('editorRail')"); // 骨架归一化
  // ruler 只切换 no-ruler 类，不再写右轨容器的显隐
  const ruler = shellSource('ruler');
  expect(ruler).toContain("getElementById('editorRail')?.classList.toggle('no-ruler'");
  expect(ruler).not.toMatch(/rail\.style\.display/);
  // 开关动作与自动收起只经宿主配置，不再有逐视图分支
  expect(shellSources().join('\n')).not.toMatch(/setMinimapVisible|setMinimapAutoHideShort|attachMinimap|detachMinimap|reattachMinimap|hasMinimap/);
});

// ── 首屏静态闭包硬断言（黑名单全量核对，不再只抽查壳层模块） ──
// 从 src/main.ts 出发递归追踪全部会产生运行时模块边的静态 import（TS AST：值导入、副作用导入、
// 非 type 的值再出口），闭包内不得出现任何重依赖。语种词典按源契约只要求「不得同时静态导入」，
// 这里保留更严口径：任一语种词典进入闭包即判红——首屏只应加载当前语种，词典只允许经 i18n.ts
// 的动态 import 按语种加载，任一静态进入都意味着语种拆包在某条边上失效。
// 另一口径（本图不覆盖，勿混淆）：CSS 的 @import / url() 与构建器把动态边合入静态 chunk 的结果
// 都不在源码模块图里——CSS 资源由构建期核算（scripts/bundle-budget.mjs 的产物口径），动态边静态化
// 由产物 chunk 图核对，此处只锁源码层面的静态闭包。

const ROOT = fileURLToPath(new URL('../', import.meta.url));

/** TS AST 解析静态导入/再导出的模块说明符：只有会产生运行时模块边的写法才算首屏闭包边——
 *  值导入（`import {x} from`）、副作用导入（`import './x'`）、非 type 的值再出口（`export {x} from`）。
 *  `import type` 与 `export type ... from` 编译期擦除，不算边。AST 取词不受行首缩进、跨行换行、
 *  注释位置影响（此前的逐行正则在这些写法上有盲区）。 */
function staticImportSpecifiers(src: string): Array<{ spec: string; kind: string }> {
  const out: Array<{ spec: string; kind: string }> = [];
  const source = ts.createSourceFile('closure.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!node.importClause) out.push({ spec: node.moduleSpecifier.text, kind: 'side-effect' });
      else if (!node.importClause.isTypeOnly) out.push({ spec: node.moduleSpecifier.text, kind: 'value' });
    } else if (
      ts.isExportDeclaration(node) && !node.isTypeOnly &&
      node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
    ) {
      out.push({ spec: node.moduleSpecifier.text, kind: 'reexport' });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** 相对说明符 → 仓库内 .ts / .json 文件路径；解析不出（裸包名 / 非源码 / CSS 等资源）返回 null */
function resolveLocal(fromFile: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = posix.normalize(posix.join(posix.dirname(fromFile), spec));
  for (const candidate of [`${base}.ts`, `${base}/index.ts`, base]) {
    if (existsSync(join(ROOT, candidate)) && (candidate.endsWith('.ts') || candidate.endsWith('.json'))) return candidate;
  }
  return null;
}

/** 重依赖包黑名单：包名及其 `/` 子路径都算命中（项目实际使用 `pdfjs-dist/build/pdf.mjs` 这类子路径导入）。
 *  `@codemirror/`、`prosemirror-` 是前缀形态已覆盖子路径；markdown-it、pdfjs-dist、docx-preview 按
 *  「精确包名或其 `/` 子路径」匹配——`markdown-it-x` 这类无关包不得误伤。 */
const BANNED_PACKAGES = /^(@codemirror\/|prosemirror-|markdown-it(?:\/|$)|pdfjs-dist(?:\/|$)|docx-preview(?:\/|$)|@tauri-apps\/plugin-dialog(?:\/|$))/;
const BANNED_FILES = [
  'src/markdown-view/export-ir.ts',
  'src/markdown-view/export-figures.ts',
  'src/markdown-view/s3-presets.ts',
  'src/markdown-view/unicode-emojis.json',
  'src/markdown-view/render-service.ts',
  'src/markdown-view/pm/window/block-window.ts',
  'src/pdf-view/view.ts',
  'src/compare-view/layout.ts',
  'src/compare-view/source.ts',
  'src/file-tree/tree.ts',
  'src/shell/settings.ts',
  'src/shell/app-dialogs.ts',
  'src/shell/help.ts',
  'src/shell/snapshot-history.ts',
  'src/shell/palette-theme.ts',
  'src/shell/image-ingest.ts',
  'src/shell/lifecycle-guard.ts',
  'src/shell/dialogs-forms.ts',
  'src/shell/export-ops.ts',
];

function checkClosure(entry: string, bannedPackages: RegExp, bannedFiles: readonly string[]) {
  const violations: string[] = [];
  const seen = new Set<string>([entry]);
  const queue = [entry];
  while (queue.length > 0) {
    const file = required(queue.pop());
    if (!file.endsWith('.ts')) continue;
    const src = readFileSync(join(ROOT, file), 'utf8');
    for (const { spec } of staticImportSpecifiers(src)) {
      if (bannedPackages.test(spec)) violations.push(`${file} -> ${spec}`);
      const local = resolveLocal(file, spec);
      if (!local) continue;
      if (bannedFiles.includes(local)) violations.push(`${file} -> ${local}`);
      // 更严口径：任一语种词典进入闭包即失败（源契约只禁双份同入，见上文说明）
      if (local === 'src/common/i18n/zh-CN.ts' || local === 'src/common/i18n/en-US.ts') violations.push(`${file} -> ${local}`);
      if (!seen.has(local)) { seen.add(local); queue.push(local); }
    }
  }
  expect(seen.size, '闭包应已覆盖启动路径').toBeGreaterThan(5);
  expect(violations, violations.join('\n')).toEqual([]);
}

it('首屏静态闭包（自 main.ts 递归）不含任何重依赖、低频弹窗、compare-view 泄漏与语种词典', () => {
  checkClosure('src/main.ts', BANNED_PACKAGES, BANNED_FILES);
});

it('常规 Markdown 的渲染面不会通过图片粘贴与拖放加载源码编辑器', () => {
  checkClosure('src/markdown-view/pm/view.ts', /^@codemirror\//, [
    'src/markdown-view/imagehost.ts', 'src/markdown-view/pm/window/block-window.ts',
    'src/markdown-view/unicode-emojis.json', 'src/markdown-view/render-service.ts',
  ]);
});

// 黑名单与本地解析的口径反例（防漏报回归）：匹配只认包名及其 `/` 子路径，形近包名不得误伤；
// 本地模块按项目规则（相对路径、省略扩展名）解析，解析不出的裸包名不进闭包但也不得算本地边。
it('重依赖黑名单按包名及其子路径匹配：子路径导入判红，形近包名不误伤', () => {
  const banned = ['pdfjs-dist', 'pdfjs-dist/build/pdf.mjs', 'markdown-it/lib/index.mjs', 'docx-preview', 'docx-preview/dist/style.css', '@codemirror/view', 'prosemirror-model'];
  const allowed = ['markdown-it-x', 'pdfjs-dist-legacy', 'docx-preview-types', 'codemirror-x', 'prosemirrorx'];
  for (const spec of banned) expect(BANNED_PACKAGES.test(spec), spec).toBe(true);
  for (const spec of allowed) expect(BANNED_PACKAGES.test(spec), spec).toBe(false);
});

it('本地模块解析按项目规则跟踪：相对路径与省略扩展名；裸包名与无 index 的目录不是本地边', () => {
  expect(resolveLocal('src/shell/app.ts', './autosave')).toBe('src/shell/autosave.ts');
  expect(resolveLocal('src/shell/app.ts', '../common/i18n')).toBe('src/common/i18n.ts');
  expect(resolveLocal('src/main.ts', './shell/app')).toBe('src/shell/app.ts');
  // 漏解析会把一条真实闭包边当成外部包放过：省略扩展名与 ./ 前缀是项目里的主流写法
  expect(resolveLocal('src/common/i18n.ts', './i18n/zh-CN')).toBe('src/common/i18n/zh-CN.ts');
  expect(resolveLocal('src/main.ts', 'vue')).toBeNull();
  expect(resolveLocal('src/main.ts', './common')).toBeNull(); // src/common 无 index.ts：不得误解析成目录
});
