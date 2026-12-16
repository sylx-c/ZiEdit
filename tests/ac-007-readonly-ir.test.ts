// MD-001 语义反转回归锁（007 v0.15，UX-B 批）：只读 .md 同权进即时渲染。
// v2.6 起「查看/编辑」双模式删除——所有形态都在编辑缓冲内承载，只读不再是 IR 的独立闸
// （写盘失败统一走 E1003、另存为可用，007 规则 6 v0.15：只读 .md 不再禁入任何形态）。
// 纯函数侧锁在 src/common/mode.test.ts（sanitize 只读 md 选 wysiwyg → 'wysiwyg'）。
// 源码契约锁：UI 闸 wysiwygEligible 不得回漂引入只读判断。
import { required } from './required';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const app = readFileSync(fileURLToPath(new URL('../src/shell/workbench-state.ts', import.meta.url)), 'utf8');
const mode = readFileSync(fileURLToPath(new URL('../src/common/mode.ts', import.meta.url)), 'utf8');

describe('MD-001 v0.15：只读 Markdown 同权进即时渲染（源码契约锁）', () => {
  it('UI 闸 wysiwygEligible 委托 mode.ts，不含只读/草稿排除（形态闸只剩 Markdown/≤4MiB）', () => {
    // 批1c：体量判决收口 mode.ts，UI 闸仅委托——不得回漂引入只读判断或草稿排除。
    const m = /const wysiwygEligible = \(tab: TabState\): boolean =>[\s\S]{0,200}?;/.exec(app);
    expect(m).toBeTruthy();
    expect(required(m)[0]).toContain('menuWysiwygEligible(tab.language, workbench.docs.store.sizes.get(tab.path))');
    expect(required(m)[0]).not.toMatch(/!tab\.path\.startsWith\('draft:\/\/'\)/); // 草稿按 language 放行，不得回漂排除草稿
    expect(required(m)[0]).not.toMatch(/store\.readonly/); // 只读闸不得回漂（保存侧 E1003 统一兜底）
    // 纯函数侧（单一真相源）：语言闸 + 4MiB 上限，无只读判断。
    const f = /export function wysiwygEligibleFile\(meta: ModeMeta\): boolean \{[\s\S]{0,200}?\}/.exec(mode);
    expect(f).toBeTruthy();
    expect(required(f)[0]).toMatch(/meta\.language === 'Markdown'/);
    expect(required(f)[0]).toMatch(/<= WYSIWYG_LIMIT/);
    expect(required(f)[0]).not.toMatch(/readonly/i);
  });
});
