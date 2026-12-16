// 008-AC-11/12/13 比较视图重设计回归锁（P3-23，008 v0.4）：
//   差异导航/折叠/统计三判决 + 视觉契约。
// 本文件锁三件容易漂移的判决与一整套视觉契约：
//   1) 折叠口径（规则 15）：≤2 行的等值段夹在差异之间不折叠（铺开作上下文），≥3 行折叠；
//      首/尾等值段不享受铺开（免取消折叠后又一路铺开到底）；
//   2) 差异统计（规则 8）：替换取两侧较大行数、插入数 B 侧、删除数 A 侧，受影响行数不双计；
//   3) 差异导航（规则 14）：1-based 序号环绕步进（首→退=末、末→进=首、未定位→进=首）；
//   4) 类别隐藏对象完整（规则 9 v0.4）：行级类别被隐藏时行底色与中缝徽标一并撤下；
//   5) 源码/CSS 契约锁：单一来源键位（NAV_SHORTCUTS 禁字面量回漂）、--cmp-top 头高驱动
//      （修前写死 34px，三层头一上就错位）、色轨/斜纹/双通道下划线/概览视口框等视觉条款。
import { required } from './required';
import { readGlobalStyles } from './styles-source';
import { rustCommandSource } from './rust-command-source';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { shellSource, shellSources, withOptionalCtx } from './shell-sources';
import {
  CTX_MAX,
  NAV_SHORTCUTS,
  ROW_H,
  SKIP_H,
  blockRows,
  chordLabel,
  diffCounts,
  diffIdxList,
  diffStat,
  lineCatClass,
  lineCatKey,
  layoutBlocks,
  lineParts,
  stepIndex,
  toViewBlocks,
  totalHeight,
} from '../src/compare-view/layout';
import type { CmpBlock, CmpDetailLine } from '../src/common/ipc';
import { dict, tf } from '../src/common/i18n';

const read = (rel: string): string => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

// 块构造：aEnd/aStart-1 = 该侧无行（与 Rust 侧 diff 块的表示同口径）
const eq = (aStart: number, n: number, bStart = aStart): CmpBlock => ({
  kind: 'equal',
  aStart,
  aEnd: aStart + n - 1,
  bStart,
  bEnd: bStart + n - 1,
});
const rep = (aStart: number, aN: number, bStart: number, bN: number): CmpBlock => ({
  kind: 'replace',
  aStart,
  aEnd: aStart + aN - 1,
  bStart,
  bEnd: bStart + bN - 1,
});
const del = (aStart: number, n: number): CmpBlock => ({
  kind: 'delete',
  aStart,
  aEnd: aStart + n - 1,
  bStart: 1,
  bEnd: 0,
});
const ins = (bStart: number, n: number): CmpBlock => ({
  kind: 'insert',
  aStart: 1,
  aEnd: 0,
  bStart,
  bEnd: bStart + n - 1,
});

/** 典型样例：首 5 行相同 / 改 / 夹 2 行相同 / 改 / 10 行相同 / 改 / 尾 2 行相同 + 增 + 删 + 不等长替换 */
const BLOCKS: CmpBlock[] = [
  eq(1, 5),
  rep(6, 1, 6, 1),
  eq(7, 2),
  rep(9, 1, 9, 1),
  eq(10, 10),
  rep(20, 1, 20, 1),
  eq(21, 2),
  ins(24, 4),
  del(23, 2),
  rep(40, 3, 26, 1),
];

describe('008 AC-12：相等区域折叠口径（规则 15）', () => {
  it('夹在差异之间且 ≤2 行的等值段派生为 context（铺开作上下文行）', () => {
    const vb = toViewBlocks(BLOCKS);
    expect(vb[2].kind).toBe('context'); // 2 行，两侧都是差异
    expect(vb[6].kind).toBe('context'); // 同为 2 行且后面还有增/删/改
    // 首段（5 行）不派生：首段没有上文可比，照常走折叠判决
    expect(vb[0].kind).toBe('equal');
    expect(vb[4].kind).toBe('equal'); // 10 行，超阈值
    // 尾段：1 行等值段收尾 → 不派生（尾部没有下文可比）
    const tail = toViewBlocks([rep(1, 1, 1, 1), eq(2, 1)]);
    expect(tail[1].kind).toBe('equal');
    expect(layoutBlocks(tail, true, new Set())[1].height).toBe(ROW_H);
  });

  it('折叠判决：仅差异态下 5/10 行段折叠成一行，2 行上下文段恒铺开', () => {
    const vb = toViewBlocks(BLOCKS);
    const disp = layoutBlocks(vb, true, new Set());
    const at = (i: number) => required(disp.find(d => d.idx === i));
    expect(at(0).height).toBe(SKIP_H); // 首段 5 行折叠
    expect(at(2).height).toBe(2 * ROW_H); // 上下文 2 行铺开
    expect(at(4).height).toBe(SKIP_H); // 10 行折叠
    expect(at(6).height).toBe(2 * ROW_H); // 上下文 2 行铺开
  });

  it('阈值边界：3 行（CTX_MAX+1）即折叠，恰 2 行不折', () => {
    const three = toViewBlocks([rep(1, 1, 1, 1), eq(2, 3), rep(5, 1, 5, 1)]);
    expect(three[1].kind).toBe('equal'); // 3 > CTX_MAX：不派生上下文
    const d3 = layoutBlocks(three, true, new Set());
    expect(d3[1].height).toBe(SKIP_H);
    const two = toViewBlocks([rep(1, 1, 1, 1), eq(2, CTX_MAX), rep(4, 1, 4, 1)]);
    expect(two[1].kind).toBe('context');
    expect(layoutBlocks(two, true, new Set())[1].height).toBe(CTX_MAX * ROW_H);
  });

  it('展开（expanded）与关「仅差异」都还原为逐行铺开', () => {
    const vb = toViewBlocks(BLOCKS);
    expect(layoutBlocks(vb, true, new Set([0]))[0].height).toBe(5 * ROW_H);
    expect(layoutBlocks(vb, false, new Set())[0].height).toBe(5 * ROW_H);
  });

  it('布局总高 = 末块 top + height（概览条百分比分母）', () => {
    const disp = layoutBlocks(toViewBlocks(BLOCKS), true, new Set());
    const last = disp[disp.length - 1];
    expect(totalHeight(disp)).toBe(last.top + last.height);
    expect(totalHeight([])).toBe(0);
  });
});

describe('008 AC-13 前置：差异统计（规则 8）', () => {
  it('替换取两侧较大行数、插入数 B 侧、删除数 A 侧，受影响行数不双计', () => {
    const st = diffStat(BLOCKS);
    // 三个 1:1 替换（各 1 行）+ 一个 3:1 替换（取 3） = 6
    expect(st.chg).toBe(1 + 1 + 1 + 3);
    expect(st.add).toBe(4);
    expect(st.del).toBe(2);
    expect(st.affected).toBe(st.chg + st.add + st.del);
  });

  it('计数行「N 处差异 · M 行受影响」与导航表同源', () => {
    const dc = diffCounts(BLOCKS);
    expect(dc.diffs).toBe(6); // 4 replace + 1 insert + 1 delete
    expect(dc.affected).toBe(diffStat(BLOCKS).affected);
    expect(diffIdxList(toViewBlocks(BLOCKS))).toHaveLength(dc.diffs);
    // 视图实际传入的是 ViewBlock[]（含派生 context）：上下文块不是差异处
    // （修前 diffCounts 只排 equal，头显 7 处而导航显 1/4，两处自相矛盾）
    expect(diffCounts(toViewBlocks(BLOCKS)).diffs).toBe(dc.diffs);
    expect(diffCounts(toViewBlocks(BLOCKS)).affected).toBe(dc.affected);
  });

  it('无差异文件：0 处差异 / 0 行受影响（导航显示 –/– 的数据来源）', () => {
    expect(diffCounts([eq(1, 9)])).toEqual({ diffs: 0, affected: 0 });
    expect(diffIdxList(toViewBlocks([eq(1, 9)]))).toHaveLength(0);
  });
});

describe('008 AC-11：差异导航环绕步进（规则 14）', () => {
  it('前进：未定位→首处，末处→首处（环绕）', () => {
    expect(stepIndex(0, 3, 1)).toBe(1);
    expect(stepIndex(1, 3, 1)).toBe(2);
    expect(stepIndex(3, 3, 1)).toBe(1);
  });

  it('后退：未定位→末处，首处→末处（环绕）', () => {
    expect(stepIndex(0, 3, -1)).toBe(3);
    expect(stepIndex(1, 3, -1)).toBe(3);
    expect(stepIndex(2, 3, -1)).toBe(1);
  });

  it('无差异时恒 0（不越界、计数显示 –/–）', () => {
    expect(stepIndex(0, 0, 1)).toBe(0);
    expect(stepIndex(0, 0, -1)).toBe(0);
  });

  it('导航表跳过等值与上下文块（上下文不是差异处）', () => {
    expect(diffIdxList(toViewBlocks(BLOCKS))).toEqual([1, 3, 5, 7, 8, 9]);
  });
});

describe('行级类别映射（规则 9 v0.4：隐藏该类别时三处对象一并撤下）', () => {
  it('EOL 归入「行尾空白」类：绿底 + 行尾徽标；编码类走蓝', () => {
    expect(lineCatKey('eol')).toBe('whitespace');
    expect(lineCatKey('encoding')).toBe('encoding');
    expect(lineCatKey(null)).toBeNull();
    expect(lineCatClass('eol')).toBe('cat-whitespace');
    expect(lineCatClass('encoding')).toBe('cat-encoding');
    expect(lineCatClass(null)).toBeNull();
  });
});

describe('行渲染分段（lineParts：单侧行不空白，harness 实测抓出）', () => {
  const line = (over: Partial<CmpDetailLine>): CmpDetailLine => ({
    no: 15, text: 'only in a line', lineCat: null, spans: [], ...over,
  });

  it('空 spans（删除块 A 侧 / 插入块 B 侧 / 不等长替换的多出行）回退整行文本', () => {
    // 修前视图只遍历 spans：这些行整行空白，删除/插入块看不到内容
    expect(lineParts(line({}), 'a')).toEqual([{ text: 'only in a line', cat: null }]);
    expect(lineParts(line({ text: 'inserted in b' }), 'b')).toEqual([{ text: 'inserted in b', cat: null }]);
  });

  it('配对行按 spans 分段：等值段 cat=null（纯文本），差异段带类别', () => {
    const paired = line({
      text: 'user аdmin',
      spans: [
        { textA: 'user ', textB: 'user ', cat: 'content', eq: true },
        { textA: 'а', textB: 'a', cat: 'homoglyph' },
        { textA: 'dmin', textB: 'dmin', cat: 'content', eq: true },
      ],
    });
    expect(lineParts(paired, 'a')).toEqual([
      { text: 'user ', cat: null },
      { text: 'а', cat: 'homoglyph' },
      { text: 'dmin', cat: null },
    ]);
    expect(lineParts(paired, 'b')[1]).toEqual({ text: 'a', cat: 'homoglyph' });
  });

  it('视图只落 DOM 不写第二份判决（renderSpans 引 lineParts）', () => {
    const viewSrc = read('src/compare-view/view.ts');
    const fn = viewSrc.slice(viewSrc.indexOf('private renderSpans'));
    expect(fn.slice(0, 500)).toContain('lineParts(line, side)');
    expect(fn).not.toContain('line.spans');
  });
});

describe('布局契约锁（防视觉条款回漂）', () => {
  const css = readGlobalStyles();
  const viewSrc = read('src/compare-view/view.ts');
  // 壳层拆分（006 T068–T070）后：对比视图挂载归 view-router，动作定义归 action-registry。
  const routerSrc = shellSource('adapters/compare-table-adapters');
  const actionsSrc = shellSource('actions/view-appearance-actions');

  it('008 v0.6 三缺口清偿：行点击跳转 / 编码转换另存 / 规范化预览（源码契约）', () => {
    const panelsSrc = read('src/shell/panels.ts');
    const ipcSrc = read('src/common/ipc.ts');
    const rsSrc = rustCommandSource('compare');
    const libRs = read('src-tauri/src/lib.rs');
    // 行点击跳转（规则 11）：rowShell 接 onJump，shell 侧 openPath(anchor)/活动标签直达
    expect(viewSrc).toContain('onJump?: (path: string, line: number) => void');
    expect(viewSrc).toMatch(/cmp-jump/);
    expect(css).toContain('.cmp-row .cmp-jump{cursor:pointer}');
    // 回调参数的类型注解随 ctx 类型收窄可变，不是契约
    expect(routerSrc).toMatch(/onJump: \(path(?:: [\w]+)?, line(?:: [\w]+)?\) =>/);
    expect(routerSrc).toMatch(withOptionalCtx('switchAnchor.set(path, line)'));
    // 编码转换另存（规则 13 + 002 规则 21a）：命令 + 对话框 + 双入口（编辑菜单/对比头部）
    expect(rsSrc).toContain('pub fn encode_convert_impl');
    expect(rsSrc).toContain('pub async fn encode_convert_save');
    expect(libRs).toContain('commands::compare::encode_convert_save');
    expect(ipcSrc).toContain("invoke<number>('encode_convert_save'");
    expect(panelsSrc).toContain('export function encodeConvertDialog');
    expect(viewSrc).toContain("mk('button', 'cmp-btn', t('act.encSave'))");
    expect(shellSource('actions/toolbar-actions')).toContain("id: 'edit.encSave'");
    // 规范化预览（规则 12）：预览命令 + 对话框预览区
    expect(rsSrc).toContain('fn preview_summary');
    expect(rsSrc).toContain('pub async fn normalize_preview');
    expect(libRs).toContain('commands::compare::normalize_preview');
    expect(panelsSrc).toMatch(/renderPreview\(await normalizePreview/);
    expect(css).toContain('.norm-preview');
    // EOL 元信息（规则 5）
    expect(rsSrc).toContain('eol: compare::eol_of');
    expect(viewSrc).toContain('EOL:');
  });

  it('键位单一来源：动作注册引用 NAV_SHORTCUTS，无字面量按键回漂', () => {
    expect(NAV_SHORTCUTS).toEqual({ prev: 'Alt+ArrowLeft', next: 'Alt+ArrowRight' });
    expect(actionsSrc).toContain("shortcut: NAV_SHORTCUTS.prev");
    expect(actionsSrc).toContain("shortcut: NAV_SHORTCUTS.next");
    // 修前无比较导航动作；两处若各写一份字面量，改键位必漂（壳层任意模块都不得出现字面量）
    for (const src of shellSources()) {
      expect(src).not.toContain("'Alt+ArrowLeft'");
      expect(src).not.toContain("'Alt+ArrowRight'");
    }
    // 按钮提示由同一常量派生（Alt+ArrowLeft → Alt+←）
    expect(chordLabel(NAV_SHORTCUTS.prev)).toBe('Alt+←');
    expect(viewSrc).toContain('chordLabel(NAV_SHORTCUTS.prev)');
  });

  it('滚动区/概览条起点由头高变量驱动（修前写死 34px，三层头一上即错位）', () => {
    expect(css).toContain('inset:var(--cmp-top,89px)');
    expect(css).toContain('top:var(--cmp-top,89px)');
    expect(viewSrc).toContain("setProperty('--cmp-top'");
    expect(viewSrc).toContain('measureTop');
    expect(css).not.toMatch(/\.cmp-scroller\{[^}]*inset:34px/);
  });

  it('三层头结构：headline/legend 定高 + A-B 对齐列头与行网格同列宽', () => {
    expect(css).toMatch(/\.cmp-headline\{[^}]*height:36px/);
    expect(css).toMatch(/\.cmp-legend\{[^}]*height:30px/);
    const grid = '48px minmax(0,1fr) 30px 48px minmax(0,1fr)';
    expect(css).toContain(`.cmp-cols{\n  display:grid;grid-template-columns:${grid};`);
    expect(css).toContain(`.cmp-row{\n  display:grid;grid-template-columns:${grid};`);
  });

  it('块铺色为左右语义柔红/柔绿 + 3px 行号槽色轨（旧侧 A 栏柔红，新侧 B 栏柔绿）', () => {
    expect(css).toContain('background:var(--diff-del-row)');
    expect(css).toContain('background:var(--diff-add-row)');
    expect(css).toContain('background:var(--diff-del-gutter);color:var(--diff-del-text);');
    expect(css).toContain('box-shadow:inset 3px 0 0 var(--c-red);');
    expect(css).toContain('background:var(--diff-add-gutter);color:var(--diff-add-text);');
    expect(css).toContain('box-shadow:inset 3px 0 0 var(--c-green);');
  });

  it('行内类别标记（特殊类别柔洗底 + 彩底线、纯内容局部差异清透圆角块）与未变文本降档、缺失侧斜纹', () => {
    expect(css).toMatch(/\.cmp-cat\.cat-homoglyph\{[^}]*box-shadow:inset 0 -1\.5px 0 currentColor/);
    expect(css).toContain('.cmp-tx.cmp-a .cmp-cat.cat-content,.cmp-unified.side-a .cmp-cat.cat-content{background:var(--diff-del-word)');
    expect(css).toContain('.cmp-tx.cmp-b .cmp-cat.cat-content,.cmp-unified.side-b .cmp-cat.cat-content{background:var(--diff-add-word)');
    expect(css).toContain('.cmp-eq{color:var(--muted)}');
    expect(css).toMatch(/\.cmp-tx\.cmp-absent\{[^}]*repeating-linear-gradient/);
  });

  it('折叠行居中且 hover 显「展开」；徽标文本不再内嵌「点击展开」', () => {
    expect(css).toMatch(/\.cmp-skip\{[^}]*justify-content:center/);
    expect(css).toMatch(/\.cmp-skip \.act\{[^}]*opacity:0/);
    expect(css).toMatch(/\.cmp-skip:hover \.act\{opacity:1\}/);
    expect(tf('cmp.sameLines', 9)).not.toMatch(/点击展开|click/i);
    expect(viewSrc).toContain("mk('span', 'act', t('cmp.expand'))");
  });

  it('概览条：视口框 + 当前块标记 + 12px 宽（点击/拖动定位）', () => {
    expect(css).toContain('.cmp-ov-view{');
    expect(css).toContain('.cmp-ov-cur{');
    expect(css).toContain('var(--cmp-map-w,12px)');
    expect(viewSrc).toContain('updateOvView');
    expect(viewSrc).toContain("window.addEventListener('mousemove'");
  });

  it('类别 chip：色点 + 空心点表示已过滤 + 六类色板一一对应（v0.6：BOM 入图例、纯内容差异无图例项）', () => {
    expect(css).toMatch(/\.cmp-chip \.dot\{[^}]*background:currentColor/);
    expect(css).toMatch(/\.cmp-chip\.off \.dot\{[^}]*background:transparent;box-shadow:inset 0 0 0 1px currentColor/);
    for (const [cls, tok] of [
      ['cat-encoding', '--c-blue'],
      ['cat-homoglyph', '--c-violet'],
      ['cat-normalize', '--c-teal'],
      ['cat-invisible', '--c-amber'],
      ['cat-whitespace', '--c-green'],
      ['cat-bom', '--diff-del'],
    ] as const) {
      expect(css).toContain(`.cmp-chip.${cls}{color:var(${tok})}`);
    }
    // v0.6 口径：content chip 已除（纯内容差异非六类）；BOM 徽标规则在档
    expect(css).not.toContain('.cmp-chip.cat-content');
    expect(viewSrc).not.toContain("{ key: 'content'");
    expect(viewSrc).toContain("{ key: 'bom'");
    expect(css).toContain('.cmp-bom-badge');
    expect(viewSrc).toMatch(/metaA\?\.bom .*!== .*metaB\?\.bom/);
  });

  it('类别隐藏时行底色与徽标一并撤下（fillDetail 单点判决）', () => {
    expect(viewSrc).toContain('this.hiddenCats.has(lineCatKey(cat) ?? ');
    expect(viewSrc).toMatch(/if \(!cat \|\| this\.hiddenCats\.has\(lineCatKey\(cat\)[\s\S]{0,120}return;/);
    // 徽标只在未被隐藏时创建（不是先建后删）
    const fill = viewSrc.slice(viewSrc.indexOf('private fillDetail'));
    expect(fill.indexOf('hiddenCats.has(lineCatKey')).toBeLessThan(fill.indexOf("mk('span', 'cmp-badge'"));
  });

  it('块行数：等值块按 A 侧行数，变更块取两侧较大者', () => {
    expect(blockRows(eq(1, 4))).toBe(4);
    expect(blockRows(rep(1, 3, 1, 1))).toBe(3);
    expect(blockRows(ins(1, 5))).toBe(5);
  });
});

describe('i18n 两语齐全（中文界面下导航/统计/折叠行不得回退成 key 文本）', () => {
  it('导航/统计/折叠键两语齐全且插值可用', () => {
    for (const k of [
      'cmp.navPrev',
      'cmp.navNext',
      'cmp.legendLabel',
      'cmp.legendNote',
      'cmp.affectedRows',
      'cmp.expand',
      'cmp.navPosNone',
      'cmp.sameLines',
    ]) {
      expect(dict('zh-CN')[k], `zh ${k}`).toBeTruthy();
      expect(dict('en-US')[k], `en ${k}`).toBeTruthy();
    }
    expect(tf('cmp.affectedRows', 12)).toMatch(/12/);
    expect(tf('cmp.sameLines', 9)).toMatch(/9/);
  });
});

describe('008 扩展·批 1：Office 投影对比（docx/xlsx 分流契约）', () => {
  const viewSrc = read('src/compare-view/view.ts');
  const ipcSrc = read('src/common/ipc.ts');
  const rsSrc = rustCommandSource('compare');
  const officeRs = read('src-tauri/src/compare/office.rs');
  const libRs = read('src-tauri/src/lib.rs');
  const css = readGlobalStyles();

  it('后端分流：office 扩展名走投影管线，不对 ZIP 原始字节做行哈希', () => {
    expect(officeRs).toContain('pub fn office_kind');
    expect(officeRs).toContain('pub fn project_xlsx');
    expect(officeRs).toContain('pub fn hash_doc_lines');
    expect(rsSrc).toContain('fn compare_open_office');
    expect(rsSrc).toContain('OFFICE_PROJECTION_LIMIT');
    // 混合对对齐口径：投影无字节层，byte := text（否则等内容行被判全替换）
    expect(rsSrc).toContain('h.byte = h.text');
    // 采样降级不适用于投影（降级路径读原始容器字节 = 噪声）：office 主流程不得调用
    // （按调用语法判，注释里的说明文字不算）
    const from = rsSrc.indexOf('fn compare_open_office');
    const to = rsSrc.indexOf('fn office_window');
    const officeFn = rsSrc.slice(from, to > from ? to : from + 4000);
    expect(officeFn).not.toContain('hash_windows(');
  });

  it('office_lines 命令注册 + 前端封装 + 相等块取行分流', () => {
    expect(rsSrc).toContain('pub async fn office_lines');
    expect(libRs).toContain('commands::compare::office_lines');
    expect(ipcSrc).toContain("invoke<OfficeLinesResult>('office_lines'");
    // 取数分流已随数据源抽象移入 source.ts；视图只依赖 CompareSource 接口。
    const sourceSrc = read('src/compare-view/source.ts');
    expect(sourceSrc).toMatch(/officeLines\(path, from, to, options\.formula/);
    expect(viewSrc).toContain('this.source.equalLines(');
    expect(ipcSrc).toContain("officeA: 'docx' | 'xlsx' | null");
  });

  it('投影对不判 BOM（批 1 收尾）：任一侧 Office 投影时不显示 BOM 徽标', () => {
    // 投影侧 bom 恒为空串占位——混合对（office vs 带 BOM 文本）不得误报「BOM 差异」
    expect(viewSrc).toMatch(/!this\.officeA && !this\.officeB && \(this\.metaA\?\.bom/);
  });

  describe('008 扩展·批 2：Excel 家族投影对比（显示值口径 + 公式模式）', () => {
    const kindRs = read('src-tauri/src/kind_detect/mod.rs');
    const xlsxRs = read('src-tauri/src/ooxml/xlsx.rs');
    const odsRs = read('src-tauri/src/ooxml/ods.rs');

    it('office_kind 扩面：Excel 家族（含 xls/xlsb/ods）→ Xlsx，Word 家族（含 odt）→ Docx', () => {
      expect(officeRs).toContain('Some("docx" | "docm" | "dotx" | "dotm" | "odt" | "pptx" | "wps" | "dps" | "doc")');
      expect(officeRs).toContain(
        'Some("xlsx" | "xlsm" | "xltx" | "xltm" | "xlam" | "xls" | "xlsb" | "ods" | "et")'
      );
      // .xls 移出二进制黑名单（可打开可对比），.doc/.ppt 维持拒绝（spike 未决）
      const binaryFn = kindRs.slice(kindRs.indexOf('fn is_binary_ext'), kindRs.indexOf('/// 快速识别'));
      expect(binaryFn).not.toContain('"xls"');
      expect(binaryFn).not.toContain('"doc"'); // 批 6：rwml 支持，移出黑名单
      expect(binaryFn).toContain('"ppt"');
      // 语言路由扩面：odt → Docx 文本管线，xls/xlsb/ods → Xlsx 表格管线
      expect(kindRs).toContain('"docx" | "docm" | "dotx" | "dotm" | "odt" | "wps" | "doc" => "Docx"');
      expect(kindRs).toMatch(/"xlsx" \| "xlsm"[\s\S]*?"xls"[\s\S]*?"ods" =>/);
    });

    it('公式对比口径切换：compare_open/office_lines/compare_detail 透传 formula，头部开关重建视图', () => {
      expect(rsSrc).toContain('formula: Option<bool>');
      expect(ipcSrc).toContain("invoke<CmpOpenResult>('compare_open', { a, b, formula");
      expect(ipcSrc).toContain("invoke<OfficeLinesResult>('office_lines', { path, from, to, formula");
      // 打开/详情/相等块取数都经数据源；公式口径在 source.ts 透传到每一条 IPC。
      const sourceSrc = read('src/compare-view/source.ts');
      expect(sourceSrc).toMatch(/compareOpen\(options\.pathA, options\.pathB, options\.formula/);
      expect(sourceSrc).toMatch(/officeLines\(path, from, to, options\.formula/);
      expect(sourceSrc).toMatch(/compareDetail\(options\.pathA[\s\S]{0,120}options\.formula/);
      expect(viewSrc).toContain('this.source.detail(');
      // 开关只在 xlsx 侧出现；切换走整视图重建（口径变化 → 块坐标全部失效）
      expect(viewSrc).toMatch(/this\.officeA === 'xlsx' \|\| this\.officeB === 'xlsx'/);
      expect(viewSrc).toMatch(/new CompareView\(this\.host, this\.pathA, this\.pathB, this\.opts, !this\.formulaMode/);
      for (const k of ['cmp.formulaMode', 'cmp.formulaModeTitle']) {
        expect(dict('zh-CN')[k], `zh ${k}`).toBeTruthy();
        expect(dict('en-US')[k], `en ${k}`).toBeTruthy();
      }
    });

    it('显示值口径：calamine 内核 + ooxml-numfmt 渲染（哨兵与上限沿用）', () => {
      expect(xlsxRs).toContain('use ooxml_numfmt::{DateSystem, FormatOptions}');
      expect(xlsxRs).toContain('calamine');
      // xlsx/xlsb 流式逐格先检（有界红线保持）；xls/ods 整表后检（如实注释）
      expect(xlsxRs).toContain('next_cell_with_style_id');
      expect(xlsxRs).toContain('next_formula');
      for (const sentinel of ['XLSX_OPEN', 'OOXML_PACKAGE_LIMIT:100MiB', 'XLSX_SHEET_LIMIT:64', 'XLSX_ROW_LIMIT_OR_ORDER:200000', 'XLSX_COLUMN_LIMIT:1024', 'XLSX_CELL_LIMIT:32KiB', 'OOXML_TEXT_LIMIT:10MiB']) {
        expect(`${xlsxRs}${odsRs}`).toContain(sentinel);
      }
    });

    it('ods 自有有界管线：截断 content.xml 显式报错不挂起（calamine Ods 挂起缺陷的选型证据）', () => {
      expect(odsRs).toContain('ODS_TRUNCATED_CONTENT');
      expect(odsRs).toContain('truncated_content_errors_instead_of_hanging');
      expect(xlsxRs).toContain('super::ods::to_workbook(super::ods::open(path)?)');
    });
  });

  describe('008 扩展·批 3：结构化差异清单与修订报告', () => {
    const xdiffRs = read('src-tauri/src/compare/xdiff.rs');
    // 清单/修订面板已拆入 diff-list-panel.ts（视图只留开合与停靠入口），断言随之改到新位置
    const listSrc = read('src/compare-view/diff-list-panel.ts');

    it('xlsx_diff 命令：行对齐/键列模式/清单形态/总量哨兵（纯函数 + 命令注册）', () => {
      expect(xdiffRs).toContain('pub fn xlsx_diff');
      expect(xdiffRs).toContain('key_column');
      expect(xdiffRs).toContain('diff_hashes'); // 键列模式 Myers 对齐复用同一内核
      expect(xdiffRs).toContain('XLSX_DIFF_LIMIT:20000');
      for (const kind of ['cell', 'rowAdd', 'rowDel', 'sheetAdd', 'sheetDel']) {
        expect(xdiffRs).toContain(`"${kind}"`);
      }
      expect(rsSrc).toContain('pub async fn xlsx_diff');
      expect(libRs).toContain('commands::compare::xlsx_diff');
      expect(ipcSrc).toContain("invoke<XlsxDiffResult>('xlsx_diff'");
      expect(listSrc).toContain('xlsxDiff(this.deps.pathA, this.deps.pathB');
    });

    it('差异清单 UI：分组折叠 + 键列输入 + 点击定位投影行（替换批 1 的 xlsx 不挂跳转）', () => {
      expect(viewSrc).toContain("mk('button', 'cmp-btn' + (this.diffList.isOpen() ? ' on' : ''), t('cmp.diffList'))");
      expect(listSrc).toContain('cmp-list-group');
      expect(listSrc).toContain('cmp-list-entries');
      expect(listSrc).toContain('this.keyColumn');
      expect(listSrc).toMatch(/sheetLineOffsets\.get\(d\.sheet\)/);
      expect(css).toContain('.cmp-list');
      expect(css).toContain('.cmp-list-row.cmp-jump:hover');
    });

    it('修订报告：docx_revision_report 命令 + 按修订对比入口（作者/时间/增删文本）', () => {
      expect(rsSrc).toContain('pub async fn docx_revision_report');
      expect(libRs).toContain('commands::compare::docx_revision_report');
      expect(ipcSrc).toContain("invoke<DocxRevisionReport>('docx_revision_report'");
      expect(viewSrc).toContain('showRevisionReport');
      expect(viewSrc).toContain("t('cmp.revisionMode')");
      // 后端：w:ins/w:del 作者/时间/文本采集
      const docxRs = read('src-tauri/src/ooxml/docx.rs');
      expect(docxRs).toContain('pub struct RevisionRecord');
      expect(docxRs).toContain('DOCX_REVISION_LIMIT:10000');
    });

    it('扩围开关：extended 透传（默认关=批 1 口径不变）+ 页眉脚/脚注/批注/标题前缀', () => {
      const docxRs = read('src-tauri/src/ooxml/docx.rs');
      expect(docxRs).toContain('pub fn open_with_scope');
      expect(docxRs).toContain('append_scoped');
      expect(docxRs).toContain('DOCX_SCOPE_LIMIT:32');
      expect(docxRs).toMatch(/"页眉" => 0/);
      expect(ipcSrc).toContain('extended: extended ?? null');
      expect(viewSrc).toContain("new CompareView(this.host, this.pathA, this.pathB, this.opts, this.formulaMode, !this.extendedMode)");
      // M1 修复锁：三条通道（open/lines/detail）后端同口径接收 extended——
      // 修前 office_lines/compare_detail 不收该参数，扩围块取行恒读基础投影
      expect((rsSrc.match(/extended: Option<bool>/g) ?? []).length).toBeGreaterThanOrEqual(3);
      expect(rsSrc).toContain('office_window(&registry, &path, kind, from, to, formula, extended)');
      expect(rsSrc).toContain('office_window(registry, path, k, from, to, formula, extended)');
      expect(rsSrc).toContain('if extended {');
      expect(rsSrc).toContain('KIND_DOCX_EXTENDED');
      // 注册表分槽：同路径 docx 基础/扩围变体不得互相命中
      const ooxmlRs = read('src-tauri/src/commands/ooxml.rs');
      expect(ooxmlRs).toContain('entry.kind == kind');
    });

    it('i18n 两语齐全：清单/键列/扩围/修订', () => {
      for (const k of ['cmp.diffList', 'cmp.diffListEmpty', 'cmp.keyColumn', 'cmp.rowAddRef', 'cmp.rowDelRef', 'cmp.sheetAddRef', 'cmp.sheetDelRef', 'cmp.extended', 'cmp.revisionMode', 'cmp.revisionEmpty', 'cmp.revIns', 'cmp.revDel']) {
        expect(dict('zh-CN')[k], `zh ${k}`).toBeTruthy();
        expect(dict('en-US')[k], `en ${k}`).toBeTruthy();
      }
    });
  });

  describe('阶段 4：PDF 对比收口（方案 A：诚实提示，不出噪声 diff）', () => {
    it('compare_open 的 PDF 分支：pdf_unsupported 标记 + 前端提示不出 diff', () => {
      expect(rsSrc).toContain('pdf_unsupported: true');
      expect(rsSrc).toMatch(/detect_fast\(p\)\.language == Some\("Pdf"\)/);
      expect(ipcSrc).toContain('pdfUnsupported?: boolean');
      expect(viewSrc).toContain("res.pdfUnsupported");
      expect(viewSrc).toContain("t('cmp.pdfUnsupported')");
      expect(css).toContain('.cmp-pdf-note');
      // 注释里的决策依据（方案 A：文本层常为空，空对空误报 0 差异）
      expect(rsSrc).toContain('误报 0');
    });
    it('i18n 两语齐全：PDF 暂不支持提示', () => {
      expect(dict('zh-CN')['cmp.pdfUnsupported']).toContain('PDF');
      expect(dict('en-US')['cmp.pdfUnsupported']).toContain('PDF');
    });
  });

  describe('批 6：双表对照（A/B 同名 sheet 并排联动 + 点击定位单元格）', () => {
    // 双表面板已拆入 duo-panel.ts；清单头部入口条目留在 diff-list-panel.ts，断言随之改到新位置
    const duoSrc = read('src/compare-view/duo-panel.ts');
    const listSrc = read('src/compare-view/diff-list-panel.ts');

    it('面板结构：差异清单头部入口 + 双表同步滚动 + 差异行/格高亮', () => {
      expect(duoSrc).toContain('toggleDuo()');
      expect(listSrc).toContain("mk('button', 'cmp-btn' + (this.deps.duo.isOpen() ? ' on' : ''), t('cmp.duo'))");
      expect(duoSrc).toMatch(/to\.scrollTop = from\.scrollTop/);
      expect(duoSrc).toMatch(/link\(left\.scroller, right\.scroller\)/);
      expect(duoSrc).toContain('cmp-duo-diff');
      expect(duoSrc).toContain('cmp-duo-cell-diff');
      expect(duoSrc).toContain('cmp-duo-cell-hit');
      expect(css).toContain('.cmp-duo{');
      expect(css).toContain('.cmp-duo-body{flex:1;display:grid;grid-template-columns:1fr 1fr');
    });
    it('点击定位：双表打开时清单条目走 duoLocate（sheet 切换 + 滚动 + 闪烁格）；关闭时投影行定位保留', () => {
      expect(listSrc).toContain('locate(d.sheet, d.row');
      expect(listSrc).toMatch(/if \(this\.deps\.duo\.isOpen\(\)\) \{[\s\S]{0,120}locate/);
      // M2 窗口补取：滚动/定位按可视窗口取数（修前固定前 200 行不补取）
      expect(duoSrc).toMatch(/duoEnsure\('A', 1, 60, gen\)/);
      expect(duoSrc).toContain('this.fetchRecords(path, sheetIndex, from, to)');
      expect(duoSrc).toContain('options.fetchRecords ?? xlsxRecords');
      // M3+M2 滚动联动：用户意图驱动侧判定（去掉事件计数——赋值被钳制为同值时
      // 不发 scroll 事件，计数会泄漏并吞掉用户下一次真实滚动）
      expect(duoSrc).toContain('if (driver && driver !== from) return;');
      expect(duoSrc).toContain(
        "for (const type of ['wheel', 'pointerdown', 'touchstart', 'keydown'] as const)"
      );
      // 差异索引供高亮：fillDiffList 顺带产出 sheet→row→cols
      expect(listSrc).toMatch(/diffIndex\.set\(d\.sheet/);
      // destroy 作废迟到渲染
      expect(duoSrc).toContain('++this.duoGen');
    });
    it('i18n 两语齐全：双表对照', () => {
      for (const k of ['cmp.duo', 'cmp.duoTitle']) {
        expect(dict('zh-CN')[k], 'zh ' + k).toBeTruthy();
        expect(dict('en-US')[k], 'en ' + k).toBeTruthy();
      }
    });
  });

  it('投影头部：office 侧隐藏编码/BOM/EOL 改示投影说明；修订徽标；xlsx 侧不挂行跳转', () => {
    expect(viewSrc).toContain("t(office === 'docx' ? 'cmp.proj.docx' : 'cmp.proj.xlsx')");
    expect(viewSrc).toContain('cmp-rev-badge');
    expect(css).toContain('.cmp-rev-badge');
    // xlsx 投影行号≠Excel 行号，CsvView 无行锚——不挂 cmp-jump
    expect(viewSrc).toContain("=== 'xlsx') continue");
    for (const k of ['cmp.proj.docx', 'cmp.proj.xlsx', 'cmp.revisions', 'cmp.revisionsTitle']) {
      expect(dict('zh-CN')[k], `zh ${k}`).toBeTruthy();
      expect(dict('en-US')[k], `en ${k}`).toBeTruthy();
    }
  });
});
