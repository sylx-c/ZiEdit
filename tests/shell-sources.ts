// 壳层源码契约断言的统一读数口（T071，006 T068–T070 拆分后）。
//
// 口径（与 test-baseline.md「保留」类一致，只换载体、不放宽语义）：
// - 「某段代码存在 / 模块内先后顺序」这类肯定断言，必须指明所属模块（shellSource('<模块名>')），
//   不得把多个模块拼成「壳层任意处存在」——那会让代码漂回错误模块时测试照样通过。
// - 「某入口/旧实现不得存在」这类否定断言，才遍历全部壳层模块（shellSources()）。
// - 拆分出的模块以工厂 createX(ctx) 形式承载原闭包变量，原 `foo(...)` 可能写作 `ctx.foo(...)`；
//   withOptionalCtx(字面片段) 生成「自由标识符前可带 ctx.」的正则，其余字符逐字匹配（含空白）。
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';

const SHELL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'shell');

/** 拆分后的装配模块；app.ts 是总装单元，其余按职责各管一摊。 */
export const SHELL_ASSEMBLY_MODULES = [
  'app',
  'workbench-state',
  'document-session-service',
  'chrome-service',
  'boot-sequence',
  'global-events',
  'menu-layout',
  'view-parking',
  'adapters/text-markdown-adapters',
  'adapters/compare-table-adapters',
  'adapters/document-media-adapters',
  'actions/file-edit-actions',
  'actions/view-appearance-actions',
  'actions/toolbar-actions',
  'external-change-controller',
  'export-ops',

  'view-router',
  'file-ops',
  'action-registry',
  'statusbar',
  'tabbar',
  'shell-menus',
] as const;

export type ShellAssemblyModule = (typeof SHELL_ASSEMBLY_MODULES)[number];

const cache = new Map<string, string>();

function readShell(file: string): string {
  let text = cache.get(file);
  if (text === undefined) {
    // 文件不存在时抛错而不是返回空串：空串会让「存在」断言恒失败、却让「不存在」断言恒通过。
    text = readFileSync(join(SHELL_DIR, file), 'utf8');
    cache.set(file, text);
  }
  return text;
}

/** 读取 src/shell/<name>.ts 的源码文本；name 不带扩展名（带 .ts 也接受）。 */
export function shellSource(name: string): string {
  return readShell(name.endsWith('.ts') ? name : `${name}.ts`);
}

/** 壳层全部非测试 TS 模块的源码（文件名升序）。仅用于「任意处均不得存在」的否定断言。 */
export function shellSources(): readonly string[] {
  return readdirSync(SHELL_DIR, { recursive: true, encoding: 'utf8' })
    .filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts') && f !== 'shell-sources.ts')
    .sort()
    .map(readShell);
}

/**
 * 取单个模块内 [start, end) 的源码片段，用于「模块内先后顺序」断言。
 * 两个锚点都必须真实存在且 start 在 end 之前——锚点随重构失效时直接失败，不退化为空串或整文件。
 */
export function shellSection(src: string, start: string, end: string): string {
  const from = src.indexOf(start);
  const to = src.indexOf(end, from + 1);
  expect(from, `缺少起始锚点：${start}`).toBeGreaterThanOrEqual(0);
  expect(to, `缺少结束锚点（或位于起始锚点之前）：${end}`).toBeGreaterThan(from);
  return src.slice(from, to);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const IDENT = /[A-Za-z_$][\w$]*/y;

/**
 * 把一段字面量代码片段编译成正则：自由标识符（不是属性访问、不在字符串字面量里）前允许
 * 可选的 `ctx.` 前缀；其余字符（含空白、标点）逐字匹配。
 *
 * 例：withOptionalCtx('setReadOnly(readOnlyMode)') 匹配
 *   `setReadOnly(readOnlyMode)` 与 `ctx.setReadOnly(readOnlyMode)`，但不匹配别的标识符。
 */
export function withOptionalCtx(literal: string): RegExp {
  let out = '';
  for (let i = 0; i < literal.length; ) {
    const ch = literal.charAt(i);
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1;
      while (j < literal.length && literal[j] !== ch) j++;
      out += escapeRegExp(literal.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    IDENT.lastIndex = i;
    const m = IDENT.exec(literal);
    if (m) {
      const prev = i > 0 ? literal.charAt(i - 1) : '';
      const free = !/[\w$.]/.test(prev);
      // 标识符本身也过转义：`$t` 这类名字里的 `$` 不转义会变成行尾锚点
      out += (free ? '(?:ctx\\.)?' : '') + escapeRegExp(m[0]);
      i += m[0].length;
      continue;
    }
    out += escapeRegExp(ch);
    i++;
  }
  // 标识符边界：片段以标识符开头 / 结尾时，前后不能再接标识符字符。
  // 否则实现被整段注释掉、或只剩一个相近的更长标识符时，「代码存在」的断言照样通过。
  // 以 `.` 开头的片段不加前界：`x.then(` 里 `.` 前面本就是标识符字符。
  const leadsWithIdentifier = /^[A-Za-z_$]/.test(literal);
  const endsWithIdentifier = /[\w$]$/.test(literal);
  return new RegExp((leadsWithIdentifier ? '(?<![\\w$.])' : '') + out + (endsWithIdentifier ? '(?![\\w$])' : ''));
}
