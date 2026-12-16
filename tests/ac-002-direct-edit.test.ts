// 002-AC-21 v2.6 直接编辑面回归锁（UX-B 批，用户 2026-10-17 工单 #3/#5：删「查看/编辑」双模式）：
//   ≤10MB 文本（含磁盘只读）打开即编辑面；>10MB 流式查看面且无任何编辑入口；
//   defaultOpenMode 废止；键入即编辑/Alt+C 进列/Ctrl+E/「进入编辑」右键项全删。
//   配套 007 v0.15：Markdown 三形态（'md' 独立渲染预览删除，mdDefaultMode 历史值 preview 迁移 source）。
// 纯函数侧行为锁在 src/common/mode.test.ts；本组锁 mode.ts 类型面与壳层源码契约（入口不得回漂）。
// 壳层拆分（006 T068–T070）后：右键/模式菜单归 shell-menus；「不得存在」类断言遍历全部壳层模块。
import { required } from './required';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dict } from '../src/common/i18n';
import { shellSource, shellSources } from './shell-sources';

const menus = shellSource('shell-menus');
const mode = readFileSync(fileURLToPath(new URL('../src/common/mode.ts', import.meta.url)), 'utf8');

describe('002-AC-21 v2.6：删双模式（源码契约锁）', () => {
  it('ViewMode 恰为三模式加流式查看与表格，不含已退役的 split', () => {
    const m = /export type ViewMode = ([^;]+);/.exec(mode);
    expect(m).toBeTruthy();
    expect(required(m)[1].trim()).toBe("'view' | 'md' | 'edit' | 'wysiwyg' | 'csv'");
  });

  it('editableFile 判决不再看只读位（磁盘只读照常进编辑面，E1003/另存为在保存侧兜底）', () => {
    const m = /export function editableFile[\s\S]{0,220}?\n\}/.exec(mode);
    expect(m).toBeTruthy();
    expect(required(m)[0]).toMatch(/meta\.size <= EDIT_LIMIT/);
    expect(required(m)[0]).not.toMatch(/readonly/);
  });

  it('ModeSettings 无 defaultOpenMode 字段；已有 Markdown 文件出厂默认进渲染预览，显式偏好才进源码或即时渲染', () => {
    const m = /export interface ModeSettings \{[\s\S]{0,200}?\}/.exec(mode);
    expect(m).toBeTruthy();
    expect(required(m)[0]).not.toMatch(/defaultOpenMode\??\s*:/); // 注释里提及不算，字段不得复活
    // 不再按文件/草稿分流默认预览：渲染面有体量闸，没有显式偏好时一律渲染预览。
    expect(mode).not.toMatch(/isDraft \? 'ir' : 'preview'/);
    expect(mode).toMatch(/mdDefaultMode === 'source'\) return 'edit'/);
    expect(mode).toMatch(/mdDefaultMode === 'ir' \? 'wysiwyg' : 'md'/);
  });

  it('壳层无任何「进入编辑」入口回漂（函数/动作/工具栏/文案键全删）', () => {
    const all = shellSources();
    for (const src of all) {
      expect(src).not.toMatch(/function enterEditMode/);
      expect(src).not.toMatch(/function toggleEditMode/);
      expect(src).not.toMatch(/view\.editToggle/); // 注册表动作 + TOOLBAR_SPEC + buildMenus 三处共用此 id
      expect(src).not.toMatch(/pendingTypeChar|pendingColumnMode|onTypeIntent|onEnterColumnMode|onRequestReplaceMode/);
      expect(src).not.toMatch(/ctx\.enterEdit|msg\.enteringEdit|msg\.enterEditTimeout/);
      expect(src).not.toMatch(/ro\.blocked|ro\.openHint/);
      expect(src).not.toMatch(/settings\.defaultOpenMode/); // 设置面板行已删，历史值读入即忽略
      expect(src).not.toMatch(/'Ctrl\+E'/); // 快捷键注册随动作删除
    }
  });

  it('mdModeMenuItems 恰为三模式且不含分屏', () => {
    const m = /function mdModeMenuItems[\s\S]*?\n {2}\}/.exec(menus);
    expect(m).toBeTruthy();
    expect(required(m)[0]).toMatch(/act\.mdSource/);
    expect(required(m)[0]).toMatch(/ctx\.reg\.run\(action\)/); // 010：菜单经动作注册表执行（与状态栏、工具栏同源）
    expect(required(m)[0]).toMatch(/act\.mdWysiwyg/);
    expect(required(m)[0]).toMatch(/act\.mdPreview/);
    expect(required(m)[0]).not.toMatch(/act\.mdSplit|setMode\(tab, 'split'\)/);
    expect(required(m)[0]).not.toMatch(/setMode\(tab, 'view'\)/); // 源码项不再回落查看态
  });

  it('分屏入口全软件清零：动作、菜单与挂载分支均不存在', () => {
    for (const src of shellSources()) {
      expect(src).not.toMatch(/view\.mdSplit|tbmd\.split|act\.mdSplit/);
      expect(src).not.toMatch(/if \(mode === 'split'\)/);
      expect(src).not.toMatch(/modeMap\.set\([^)]*'split'/);
    }
  });

  it('流式查看面右键无编辑类/行批入口（textViewMenu 两口径）', () => {
    const m = /function textViewMenu[\s\S]*?\n {2,4}\}/.exec(menus);
    expect(m).toBeTruthy();
    expect(required(m)[0]).not.toMatch(/enterEdit|lineBatch/);
  });

  it('i18n：恢复预览键，废止的双模式入口仍不复活', () => {
    for (const lang of ['zh-CN', 'en-US'] as const) {
      const d = dict(lang);
      expect(d['act.editToggle']).toBeUndefined();
      expect(d['act.mdPreview']).toBeTruthy();
      expect(d['ctx.enterEdit']).toBeUndefined();
      expect(d['set.openMode']).toBeUndefined();
      expect(d['set.mdPreview']).toBeUndefined();
      expect(d['st.quick.preview']).toBeUndefined();
      // 工具栏中段的三态分段短标签（源码 | 预览 | 即时）：形态切换收敛在工具栏、状态栏模式格、视图菜单与 Ctrl+/
      expect(d['tb.mdPreview']).toBe(lang === 'zh-CN' ? '预览' : 'Preview');
      expect(d['tb.mdSource']).toBeTruthy();
      expect(d['tb.mdWysiwyg']).toBeTruthy();
      // 右键「Markdown 模式 ▸」子菜单已从全部视图移除，词条随之退役
      expect(d['ctx.mdModes']).toBeUndefined();
      // 保留：>10MB 流式提示与 PM 两形态 4 MiB 准入提示仍在用；分屏相关词条随分屏退役一并删除（006 T074）
      expect(d['edit.tooLarge']).toBeTruthy();
      expect(d['msg.mdIrTooLarge']).toBeTruthy();
      expect(d['msg.mdPreviewTooLarge']).toBeUndefined();
      for (const key of ['act.mdSplit', 'st.mode.split', 'st.quick.split', 'st.quick.splitTip', 'tb.mdSplit']) expect(d[key]).toBeUndefined();
    }
  });
});
