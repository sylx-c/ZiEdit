// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ICONS } from '../src/shell/chrome';
import { createRuler } from '../src/shell/ruler';
import type { Settings } from '../src/common/ipc';

describe('视觉打磨 S1/S2/S3', () => {
  it('粗体和删除线有独立字形，且仅含直角笔画', () => {
    for (const name of ['bold', 'strike'] as const) {
      expect(ICONS[name]).not.toBe(ICONS.table);
      expect(ICONS[name]).not.toBe(ICONS.italic);
      const paths = [...ICONS[name].matchAll(/d="([^"]+)"/g)].map(m => m[1]);
      expect(paths.length).toBeGreaterThan(0);
      for (const path of paths) expect(path.replace(/[MHVZmhvz\d .,-]/g, '')).toBe('');
    }
    expect(ICONS.bold).toContain('class="solid"');
    expect(ICONS.strike).toContain('M2 8h12');
  });

  it('CSV/xlsx 共用表头类保留字重并使用主题背景与底边线', () => {
    const css = readFileSync('src/styles.css', 'utf8');
    const rule = css.match(/\.csv-header\{([^}]+)\}/)?.[1];
    expect(rule).toContain('font-weight:600');
    expect(rule).toContain('background:var(--surface-2)');
    expect(rule).toContain('border-bottom:2px solid var(--border-strong)');
    expect(readFileSync('src/csv-view/table.ts', 'utf8')).toContain("headerRow.className = 'csv-header'");
  });

  it('图片与 CSV 态隐藏标尺，切回文本恢复且不改全局偏好（010：只认活动描述的等宽列目标）', () => {
    // 010 US4：标尺显隐只认活动描述的列标尺目标（等宽源码 / 流式面的滚动容器）与设置 showRuler，
    // 不再按路由与形态枚举。用真实的 createRuler 工厂与真实 DOM 核对：图片、CSV、Markdown 渲染面没有目标 →
    // 整行收起；源码 / 流式文本面有目标 → 显示。右轨容器的显隐由右轨宿主决定（见 tests/rail-ownership.test.ts），
    // 本函数只切 no-ruler 类。
    const ruler = document.createElement('div');
    ruler.className = 'ruler';
    document.body.appendChild(ruler);
    const rail = document.createElement('div'); rail.id = 'editorRail'; document.body.appendChild(rail);
    const settings = { showRuler: true, columnMarkers: [] } as unknown as Settings;
    let target: HTMLElement | null = null;
    const scroller = document.createElement('div');
    const rulerUi = createRuler({ rulerTarget: () => target, markerScroller: () => null, markerOverlay: null, settings, viewarea: document.body });
    const update = (next: HTMLElement | null = null): void => { target = next; rulerUi.applyRulerVisible(); };
    update(); // 图片视图：无目标
    expect(ruler.style.display).toBe('none');
    update(); // CSV 表格态：无目标
    expect(ruler.style.display).toBe('none');
    expect(rail.classList.contains('no-ruler')).toBe(true);
    update(scroller); // 源码 / 流式文本面：有等宽列目标
    expect(ruler.style.display).toBe('');
    expect(rail.classList.contains('no-ruler')).toBe(false);
    expect(rail.style.display).toBe(''); // 本函数不写右轨容器的显隐
    update(); // Markdown 渲染面：无目标
    expect(ruler.style.display).toBe('none');
    settings.showRuler = false;
    update(scroller);
    expect(ruler.style.display).toBe('none');
    ruler.remove();
    rail.remove();
  });
});
