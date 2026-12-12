// US8 T076：原生门禁迁移的源码契约。真实 WebView2 场景仍由各 gate 在隔离构建上执行；
// 本测试只防止已删除的 CM6 IR / 静态预览 / 分屏选择器与旧矩阵计数回潮，不以静态检查冒充原生 PASS。
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const read = (path: string): string => readFileSync(path, 'utf8');
const migrated = [
  'gate-lib.mjs', 'gate-release-behavior.mjs', 'gate-md-consistency.mjs', 'gate-md-surfaces.mjs',
  'gate-md-navigation.mjs', 'gate-md-editing.mjs', 'gate-md-structure.mjs', 'gate-md-early-input.mjs',
  'gate-md-images.mjs', 'gate-md-selection.mjs', 'gate-scroll-position.mjs', 'gate-ir-settle.mjs',
  'stress/native-gate-ac36.mjs', 'gate-batch1-arrow.mjs', 'gate-batch1-scroll.mjs', 'gate-ir-scroll.mjs', 'gate-walk-f.mjs',
];

describe('原生 Markdown 门禁统一 PM 迁移', () => {
  it.each(migrated)('%s 不再依赖已删除的 IR / 静态预览 / 分屏 DOM 或语料模块', file => {
    const source = read(`tests/gates/${file}`);
    for (const residue of ['.md-ir', '.md-preview', '.md-col', '.md-split', 'mdir-', 'livepreview', '分屏预览']) {
      expect(source, `${file}: ${residue}`).not.toContain(residue);
    }
  });

  it('共享量具在应用脚本前安装测试桥，三模式切换等待真实 PM 内核状态', () => {
    const lib = read('tests/gates/gate-lib.mjs');
    expect(lib).toContain('window.__zieditTest ??= {};');
    expect(lib).toContain("label === '即时渲染' || label === '渲染预览'");
    expect(lib).toContain("label === '源码视图'");
    expect(lib).toContain('.md-pm-surface .md-prose');
    expect(lib).not.toContain('分屏');
  });

  it('一致性门与冷/热性能轮职责拆分，发布验收共享同一组常量口径', () => {
    const matrix = read('tests/gates/run-md-matrix.mjs');
    const acceptance = read('scripts/release-acceptance.mjs');
    const test = read('scripts/release-acceptance.test.mjs');
    expect(matrix).toContain("'gate-md-consistency.mjs'");
    expect(matrix).toContain('CORE_CORPORA');
    expect(matrix).toContain('FULL_CORPORA');
    expect(acceptance).toContain('MARKDOWN_PERF_CORE_COUNT = 8');
    expect(acceptance).toContain('MARKDOWN_PERF_FULL_COUNT = 18');
    expect(acceptance).toContain('MARKDOWN_FUNCTIONAL_COUNT = 9');
    expect(test).toContain('MARKDOWN_PERF_CORE_COUNT');
    expect(test).toContain('MARKDOWN_FUNCTIONAL_COUNT');
  });

  it('显示环境变化只记录不否决：矩阵子项与整轮结论不因远程桌面刷新率 / 分辨率 / 缩放变化作废，发布验收只核对冷热两轮是同一个 EXE', () => {
    const matrix = read('tests/gates/run-md-matrix.mjs');
    // 子项只看自己的退出码与业务判定；整轮结论不再被 displayChanged 改判
    expect(matrix).toContain('verdict: exitCode === 0 && data.verdict === true,');
    expect(matrix).not.toContain('&& !displayChanged && !webviewChanged');
    expect(matrix).not.toMatch(/if \(matrix\.displayChanged\) matrix\.verdict = false/);
    // 显示环境只在矩阵首尾各读一次留档：子项循环里不再逐项前后拉起 PowerShell
    expect(matrix.match(/readDisplayEnvironment\(\)/g)).toHaveLength(2);
    expect(matrix).toContain('matrix.displayChanged =');
    expect(read('tests/gates/run-release-native.mjs')).not.toContain('JSON.stringify(environment.display) === JSON.stringify(displayAfter)');
    const acceptance = read('scripts/release-acceptance.mjs');
    expect(acceptance).not.toContain('displayChanged === false');
    expect(acceptance).not.toContain('JSON.stringify(cold.matrix.display)');
    expect(acceptance).toContain('cold.exeSha256 !== warm.exeSha256');
  });

  it('准入恢复 4 MiB：矩阵覆盖新增的 5 份语料与 3 项门禁，并逐形态校验辅助树不随体量增长；各门禁准入常量同源', () => {
    const matrix = read('tests/gates/run-md-matrix.mjs');
    for (const name of ['dense-2m', 'dense-4m', 'over-4m-plus1', 'mermaid-100k', 'single-line-500k']) expect(matrix).toContain(`'${name}'`);
    for (const gate of ['gate-md-window.mjs', 'gate-md-math-worker.mjs', 'gate-md-window-editing.mjs']) expect(matrix).toContain(`'${gate}'`);
    expect(matrix).toContain('axGrowthProblems(');
    expect(matrix).toContain("['preview', 'wysiwyg', 'source']");
    // 恰好 4 MiB 的语料与 +1 字节的语料由生成器精确产出
    const generator = read('tests/gates/gen-corpus.mjs');
    expect(generator).toContain('buildExact(PM_ADMISSION_BYTES, 0,');
    expect(generator).toContain('buildExact(PM_ADMISSION_BYTES, 1,');
    // 各门禁的准入常量与 mode.ts 同值
    const limit = /export const WYSIWYG_LIMIT = ([^;]+);/.exec(read('src/common/mode.ts'))![1]!;
    for (const gate of ['gate-md-surfaces.mjs', 'stress/gate-writer-capacity.mjs', 'gate-walk-f.mjs', 'gen-corpus.mjs']) {
      expect(read(`tests/gates/${gate}`), gate).toContain(`= ${limit};`);
    }
    expect(read('tests/gates/gate-md-surfaces.mjs')).not.toContain('512 * 1024');
  });

  it('发布格式/资源门包含 PDF、CSV、图片复制与 PM 生命周期真实场景', () => {
    const gate = read('tests/gates/gate-release-behavior.mjs');
    for (const scenario of ['PDF 文字层', 'PDF 全文搜索', 'CSV Shift 矩形选择', 'CSV ≤10MiB', '图片旋转缩放后复制原图', 'PM 切源码释放', 'PM 重挂与关闭']) {
      expect(gate).toContain(scenario);
    }
  });

  it('官网素材捕获使用当前 PM 阅读面，不复活旧预览选择器', () => {
    const capture = read('scripts/capture-website-assets.mjs');
    expect(capture).toContain(".md-pm-surface .md-prose h1");
    expect(capture).not.toContain('.md-preview');
  });
});
