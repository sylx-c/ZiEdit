// run-impacted.mjs —— 按改动文件精准运行受影响的测试与原生门禁（严禁无关陪跑、严禁动辄跑 20 分钟写作或 28 项全矩阵）
// 用法：
//   node tests/gates/run-impacted.mjs --dry-run          # 仅打印当前改动对应的最小测试计划，不执行
//   node tests/gates/run-impacted.mjs                    # 自动检测未提交改动（若干净则取 HEAD~1..HEAD），按需增量构建并只跑受影响项
//   node tests/gates/run-impacted.mjs --base main        # 对比指定分支/提交计算受影响门禁并执行
//   node tests/gates/run-impacted.mjs --files a.ts,b.ts  # 手动指定改动文件列表
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { workDir } from '../../scripts/work-dir.mjs';
import { domainsForProductPath } from '../../scripts/build-provenance.mjs';
import { getScriptTestManifest } from './script-test-manifest.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const GATES_DIR = path.dirname(THIS_FILE);
const REPO_ROOT = path.resolve(GATES_DIR, '..', '..');

/** 所有门禁都经由的三个共享量具：改了它们，静态契约测试之外再跑一个最便宜的原生冒烟（导航门禁 + 标题语料）。 */
export const SHARED_GATE_LIBS = new Set(['gate-lib.mjs', 'gate-criteria.mjs', 'gate-state.mjs']);
/** 需要 `<corpus.md> <out.json>` 两个位置参数、没有默认语料的历史探针：「只试跑被改的那一个」对它们不成立，交回 run-all / 手动。 */
export const SELF_RUN_UNSUPPORTED = new Set(['gate-batch1-arrow.mjs', 'gate-batch1-scroll.mjs', 'gate-batch1-physical-ab.mjs', 'gate-walk-f.mjs', 'native-gate-ac36.mjs']);
/** 日常增量导航门禁的快速采样参数：避免改一个 Markdown 模块就跑满发版级重复次数（约 8 分钟）。 */
export const NAV_FAST_ENV = Object.freeze({ ZIEDIT_NAV_REPEAT: '3', ZIEDIT_NAV_SELFCHECK: '1' });
/** 变动后依赖图无法局部覆盖（配置 / 公共测试桩 / 全局样式 / 入口骨架），必须回退全量前端单测。 */
export const FULL_VITEST_FILES = new Set([
  'vite.config.ts', 'tsconfig.json', 'tsconfig.test.json', 'tsconfig.node.json',
  'package.json', 'package-lock.json', 'index.html',
  'src/styles.css', 'src/shell/workbench-refinement.css',
  'tests/setup.ts', 'tests/shell-behavior-harness.ts', 'tests/shell-sources.ts',
]);
/** 与 CI 保持一致的全部脚本单测。 */
export const SCRIPT_TEST_FILES = Object.freeze(getScriptTestManifest(REPO_ROOT).paths);

/** 9 大能力域到定向原生门禁的默认映射（供增量测试路由与审计）。 */
export const DOMAIN_TARGETED_GATES = Object.freeze({
  markdown: ['md-editing', 'md-navigation'],
  'text-edit': ['recovery'],
  'search-replace': ['recovery'],
  compare: ['release-formats'],
  csv: ['recovery', 'release-formats'],
  formats: ['release-formats'],
  recovery: ['recovery'],
  shell: ['scroll-position'],
  metadata: [],
});

/** 非 Windows 平台跳过 Windows 专属原生门禁时的显式 SKIPPED 摘要（严禁静默当成全部通过）。 */
export function formatNonWin32SkippedNativeGates(nativeGates, platform = process.platform) {
  if (platform === 'win32' || !Array.isArray(nativeGates) || nativeGates.length === 0) return null;
  const list = nativeGates.map(g => `${g.id} (${g.script})`).join(', ');
  return `SKIPPED (non-win32 ${platform}): ${list}`;
}

/**
 * 进隔离壳二进制或随包资源的原生输入：Rust 源码与 tauri.conf.json 列出的随包资源。
 * 它们变了，只热更前端不够——而「工作区相对 HEAD 的改动」看不到切分支、拉取带来的 Rust 变化。
 */
export const isNativeBuildInput = file => /^src-tauri\/(?!target\/)/.test(file)
  || ['LICENSE', 'THIRD-PARTY-NOTICES.md', 'src/markdown-view/unicode-emojis.NOTICE.md'].includes(file)
  || /^public\/(third-party-licenses|font-licenses)\//.test(file);

/**
 * 根据改动文件列表计算最小验证计划（纯函数，无副作用，便于单测审计）。
 * 铁律：任何日常改动均不自动加入 writing-20min 或完整发布矩阵（仅正式发版封板手动运行）。
 */
export function computeImpactPlan(rawFiles, options = {}) {
  const files = [...new Set(rawFiles.map(f => String(f).replaceAll('\\', '/').replace(/^\.\//, '')).filter(Boolean))];
  const domains = [...new Set(files.flatMap(f => domainsForProductPath(f)))];
  const plan = {
    files,
    domains,
    runTypecheck: false,
    runVitest: false,
    vitestMode: 'none', // 'none' | 'files' | 'related' | 'full'
    vitestTargets: [],
    runCargoTest: false,
    runBuild: false,
    runLicenseCheck: false,
    runProvenanceTests: false,
    runLint: false,
    buildMode: 'none', // 'none' | 'frontend-only' | 'fast-dev-rust'
    nativeGates: [],   // [{ id, label, cmd, env? }]
    notes: [],         // 给执行器打印的提示（例如某个被改的门禁脚本不支持单独试跑）
    source: options.source ?? 'manual list',
    baseReference: options.baseReference ?? null,
    historyMode: options.historyMode ?? (options.source === 'worktree' ? 'worktree' : 'manual'),
    riskTier: 'None',
    checks: [],
    skippedChecks: [],
    escalationReasons: [],
    status: 'planned',
  };
  if (files.length === 0) {
    plan.skippedChecks = ['vitest', 'typecheck', 'cargo:test', 'build', 'license:check', 'script-test-manifest', 'lint', 'native-gates'];
    return plan;
  }

  const vitestTargets = new Set();
  const upgradeVitest = (mode, target = null) => {
    const rank = { none: 0, files: 1, related: 2, full: 3 };
    if (rank[mode] > rank[plan.vitestMode]) plan.vitestMode = mode;
    if (target) vitestTargets.add(target);
    plan.runVitest = plan.vitestMode !== 'none';
  };

  const gatesMap = new Map();
  // 同一脚本同一语料只跑一次：改了源码又改了它的门禁脚本时，源码映射到的门禁与脚本自检是同一次运行（输出路径不算差异）
  const gateRuns = new Set();
  const addGate = (id, label, script, args = [], env = {}) => {
    const run = `${script}|${args.join(',')}|${Object.entries(env).map(([key, value]) => `${key}=${value}`).join(',')}`;
    if (gatesMap.has(id) || gateRuns.has(run)) return;
    gateRuns.add(run);
    gatesMap.set(id, { id, label, script, args, env });
  };

  let touchedFrontendProd = false;
  let touchedRustProd = false;
  const unclassified = [];

  for (const f of files) {
    let classified = false;
    // 文档与规格不进产物：不触发任何门禁（本地私密资料本就被忽略，不会出现在改动清单里）
    if (f.startsWith('docs/') || f.startsWith('specs/') || (/^[^/]+\.md$/.test(f) && f !== 'THIRD-PARTY-NOTICES.md')) {
      continue;
    }
    // 仓库元数据不进产物也不进任何检查
    if (f === '.gitignore' || f === '.gitattributes' || f === '.gitmodules' || f === '.editorconfig' || (f.startsWith('.github/') && f !== '.github/workflows/ci.yml')) {
      continue;
    }
    if (f === 'biome.jsonc') {
      plan.runLint = true;
      continue;
    }
    // 官网素材：采集回执与素材来源证明把 website/ 列为输入，改动后要过许可 / 素材核验
    if (f.startsWith('website/')) {
      plan.runLicenseCheck = true;
      continue;
    }
    // 测试诊断工具链属于共享测试环境：全量单测 + 许可核验（它是为许可合规做的 npm override）
    if (f.startsWith('tools/')) {
      plan.runLicenseCheck = true;
      upgradeVitest('full');
      continue;
    }
    if (f.startsWith('scripts/')) {
      // 普通脚本只跑共享脚本清单里的脚本单测；发版 / 构建 / 安全脚本仍按全量影响处理
      const highRiskScript = /(?:release|provenance|build-verified|publish-release|audit|verify-license|installer)/i.test(path.basename(f));
      if (highRiskScript) upgradeVitest('full');
      plan.runProvenanceTests = true;
      if (f.includes('license') || f.includes('font') || f.includes('renderers')) plan.runLicenseCheck = true;
      continue;
    }
    // CI 工作流被契约单测逐条断言：改了它就把那份单测带上
    if (f === '.github/workflows/ci.yml') {
      upgradeVitest('files', 'tests/gates/ci-validation-tiers.test.ts');
      continue;
    }
    if (f === 'THIRD-PARTY-NOTICES.md' || f === 'LICENSE' || f.startsWith('compliance/') || f === 'package.json' || f === 'package-lock.json') {
      plan.runLicenseCheck = true;
      classified = true;
    }
    // 依赖变了：类型与全量单测都要过
    if (f === 'package.json' || f === 'package-lock.json') { plan.runTypecheck = true; plan.runBuild = true; upgradeVitest('full'); }
    if (['vite.config.ts', 'index.html', 'tsconfig.json', 'tsconfig.test.json', 'tsconfig.node.json'].includes(f)) { plan.runBuild = true; classified = true; }
    if (!classified && (f.startsWith('tests/') || f.startsWith('src-tauri/') || f.startsWith('src/') || f.startsWith('public/'))) classified = true;
    if (!classified) {
      // 任何分支都没接住的路径：fail-closed，按最宽范围验证并说明原因（契约：分类失败不得静默跳过）
      unclassified.push(f);
      plan.runTypecheck = true;
      upgradeVitest('full');
    }
    if (f.startsWith('tests/gates/')) {
      const base = path.basename(f);
      if (base.endsWith('.test.ts')) {
        upgradeVitest('files', f);
      } else if (base === 'gate-recovery.mjs' || base === 'recovery-tables.mjs') {
        addGate('recovery', '崩溃恢复与保存门禁', 'gate-recovery.mjs');
      } else if (/^gate-.*\.mjs$/.test(base) && !SHARED_GATE_LIBS.has(base)) {
        // 门禁脚本随功能下线被删除时无从自检：不登记试跑（传入的 fileExists 由命令行接磁盘；默认不查，保持纯函数）
        if (options.fileExists && !options.fileExists(f)) continue;
        if (SELF_RUN_UNSUPPORTED.has(base)) {
          // fail-closed 之外还得说清楚：直接试跑只会打印用法退出，报错误导
          plan.notes.push(`${base} 需要 <corpus.md> <out.json> 两个位置参数，不能单独试跑：请经 run-all.mjs 或手动指定语料验证`);
          continue;
        }
        // 只改了某一个门禁脚本本身：0 秒重编产品，只试跑该门禁验证脚本自身。
        // 脚本路径按相对 tests/gates 的位置传（audit/ 等子目录里的门禁不能用文件名）
        const defaultCorpus = base === 'gate-md-navigation.mjs' ? ['corpus/navigation-headings.md']
          : base === 'gate-md-surfaces.mjs' || base === 'gate-md-early-input.mjs' || base === 'gate-ir-scroll.mjs' ? ['corpus/dense-500k.md']
          : [];
        const selfEnv = base === 'gate-md-navigation.mjs' ? { ...NAV_FAST_ENV } : {};
        addGate(`self:${base}`, `验证修改的门禁脚本 ${base}`, f.slice('tests/gates/'.length), defaultCorpus, selfEnv);
      } else {
        // 共享量具与矩阵 / 构建脚本：静态契约测试通过读取源码验证它们，需走全量单测；
        // 三个共享量具再追加一个最便宜的原生冒烟（快速采样）——改坏它们要到下次有人跑门禁才暴露
        upgradeVitest('full');
        if (SHARED_GATE_LIBS.has(base)) addGate('smoke:navigation', '共享量具冒烟：Markdown 导航门禁', 'gate-md-navigation.mjs', ['corpus/navigation-headings.md'], { ...NAV_FAST_ENV });
      }
      continue;
    }
    if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(f) || f.startsWith('tests/')) {
      if (FULL_VITEST_FILES.has(f) || f.startsWith('tests/helpers/')) {
        upgradeVitest('full');
        if (FULL_VITEST_FILES.has(f)) plan.runTypecheck = true;
      }
      else if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(f)) upgradeVitest('files', f);
      else upgradeVitest('related', f);
      continue;
    }
    if (f.startsWith('src-tauri/')) {
      touchedRustProd = true;
      plan.runCargoTest = true;
      if (
        f.includes('recovery')
        || f.includes('file_engine')
        || f.includes('store.rs')
        || f === 'src-tauri/src/commands/csv.rs'
        || f === 'src-tauri/src/commands/search.rs'
        || f === 'src-tauri/src/commands/text.rs'
        || f === 'src-tauri/src/commands/misc/text_io.rs'
      ) {
        addGate('recovery', '崩溃恢复与保存门禁', 'gate-recovery.mjs');
      }
      if (
        f.includes('ooxml')
        || f.includes('kind_detect')
        || f.startsWith('src-tauri/src/compare/')
        || f.startsWith('src-tauri/src/commands/compare/')
        || f === 'src-tauri/src/commands/csv.rs'
        || f === 'src-tauri/src/file_engine/csv_edit.rs'
        || f === 'src-tauri/src/file_engine/csv_projection.rs'
      ) {
        addGate('release-formats', '多格式阅读门禁', 'run-all.mjs', ['release-formats']);
      }
      continue;
    }
    if (f.startsWith('src/csv-view/') || f === 'src/common/mode.ts') {
      addGate('recovery', '崩溃恢复与保存门禁', 'gate-recovery.mjs');
    }
    if (f.startsWith('public/') && !f.startsWith('public/renderers/')) {
      // 字体、许可文本、随包静态资源只走许可 / 素材专项检查；单独作为分支，不压低同一批里其他文件选出的 Vitest 范围
      touchedFrontendProd = true;
      plan.runLicenseCheck = true;
      const note = '静态资源使用许可/素材专项检查，不升级无关 Vitest';
      if (!plan.notes.includes(note)) plan.notes.push(note);
      continue;
    }
    if (f.startsWith('src/') || f.startsWith('public/') || ['index.html', 'vite.config.ts', 'tsconfig.json', 'tsconfig.test.json', 'tsconfig.node.json'].includes(f)) {
      touchedFrontendProd = true;
      plan.runTypecheck = true;
      if (FULL_VITEST_FILES.has(f) || f.startsWith('src/styles/')) upgradeVitest('full');
      else upgradeVitest('related', f);
      if (f.startsWith('public/renderers/')) {
        plan.runLicenseCheck = true;
        upgradeVitest('full');
      }
      // 远程图片策略（默认拒绝 + 每文档一次提示）横跨渲染内核与外壳：图片节点、粘贴净化、远程地址判定、挂载适配器、
      // 提示器与设置复选框任一处改动，都带上真实界面门禁（约 1 分钟），与下面的常规门禁叠加而不是替代。
      if (/^src\/(shell\/adapters\/(remote-image-prompt|text-markdown-adapters)\.ts|shell\/settings\.ts|markdown-view\/(local-image\.ts|pm\/clipboard\.ts|pm\/nodeviews\/image\.ts))$/.test(f)) {
        addGate('remote-images', '远程图片默认拒绝与提示门禁', 'run-all.mjs', ['remote-images']);
      }

      // 010 US2：右轨（取样协议、缩略图组件、各适配器）与视口窗口（换窗、阅读锚点）的改动都牵动「地图取样与远跳」。
      // 最小的原生用例是导航门的取证段：两态 × 两目标各 3 次 + 每个目标一次替身自检（完整 20 次留给故事收口与发版矩阵）。
      if (/^src\/(common\/rail-(surface|samples)\.ts|common\/scroll-surface\.ts|text-view\/minimap\.ts|shell\/rail-host\.ts|markdown-view\/pm\/rail-adapter\.ts|prose-view\/)/.test(f)
        || f.startsWith('src/markdown-view/pm/window/')) {
        addGate('nav:rail', '右轨地图跳转取证门禁（最小：每态每目标 3 次）', 'gate-md-navigation.mjs', ['corpus/navigation-headings.md'],
          { ZIEDIT_NAV_ONLY: 'rail', ZIEDIT_NAV_REPEAT: '3', ZIEDIT_NAV_SELFCHECK: '2' });
      }
      // 列标尺整行与右轨行的几何（标尺模块、骨架与两份样式）：任何一处改动都可能让标尺与轨道的交界错位、
      // 多出第二道线或色块。最小的原生用例是标尺定向门禁：六主题 × 100/125/150% × 地图开关。
      if (f === 'src/shell/ruler.ts' || f === 'index.html' || f === 'src/styles.css' || f.startsWith('src/styles/') || f === 'src/shell/workbench-refinement.css') {
        addGate('ruler-rail', '标尺整行与右轨交界门禁（六主题 × 100/125/150% × 地图开关）', 'gate-ruler-rail.mjs');
      }

      // 随包的 MathJax 组件与数学字体：线程与主线程共用同一份，变了要核对两侧仍然逐像素一致
      // 阅读面外壳与内核：视口窗口在这里接入阅读面（开关、预热、位置呈现），改了要把窗口相关的快速门禁带上
      if (f.startsWith('src/markdown-view/pm/view.ts') || f.startsWith('src/markdown-view/pm/kernel.ts')) {
        addGate('window-editing', '即时渲染按需可编辑窗口门禁', 'gate-md-window-editing.mjs');
        addGate('surfaces:dense-500k', '密集文档阅读面响应门禁', 'gate-md-surfaces.mjs', ['corpus/dense-500k.md']);
      }
      if (f.startsWith('public/renderers/mathjax/') || f.startsWith('public/renderers/font/')) {
        addGate('math-worker', '公式后台线程门禁', 'gate-md-math-worker.mjs');
      } else if (f.startsWith('src/markdown-view/math-worker/')) {
        addGate('math-worker', '公式后台线程门禁', 'gate-md-math-worker.mjs');
      } else if (f.startsWith('src/markdown-view/pm/nodeviews/code.ts')) {
        addGate('surfaces:single-js-400k', '大代码块阅读面门禁', 'gate-md-surfaces.mjs', ['corpus/single-js-400k.md']);
      } else if (f.startsWith('src/markdown-view/pm/window/')) {
        addGate('window-fast', '视口窗口核心门禁（子集）', 'gate-md-window.mjs', [], { ZIEDIT_WINDOW_ONLY: 'headings,table,dense-500k' });
        addGate('window-editing', '即时渲染按需可编辑窗口门禁', 'gate-md-window-editing.mjs');
        addGate('surfaces:dense-500k', '密集文档阅读面响应门禁', 'gate-md-surfaces.mjs', ['corpus/dense-500k.md']);
      } else if (f.startsWith('src/markdown-view/')) {
        addGate('md-editing', 'Markdown 编辑门禁', 'gate-md-editing.mjs');
        addGate('md-navigation', 'Markdown 导航门禁（快速采样）', 'gate-md-navigation.mjs', ['corpus/navigation-headings.md'], { ...NAV_FAST_ENV });
      } else if (/^src\/(pdf-view|csv-view|docx-rich|pptx-view|prose-view|image-view|compare-view)\//.test(f)) {
        addGate('release-formats', '多格式查看与交互门禁', 'run-all.mjs', ['release-formats']);
      } else if (f.startsWith('src/text-view/')) {
        addGate('recovery', '文本编辑、替换与崩溃恢复门禁', 'gate-recovery.mjs');
      } else if (f.startsWith('src/shell/')) {
        addGate('scroll-position', '标签与形态切换位置保持门禁', 'gate-scroll-position.mjs');
      }
    }
  }

  if (options.fullUnit && plan.runVitest) plan.vitestMode = 'full';
  plan.vitestTargets = plan.vitestMode === 'full' ? [] : [...vitestTargets];
  plan.nativeGates = [...gatesMap.values()];
  if (plan.nativeGates.length > 0) {
    if (touchedRustProd) plan.buildMode = 'fast-dev-rust';
    else if (touchedFrontendProd) plan.buildMode = 'frontend-only';
    else plan.buildMode = 'none'; // 仅修改了门禁脚本自身，直接复用现有隔离构建 EXE
  }
  // checks 的顺序就是执行器的执行顺序
  if (plan.runTypecheck) plan.checks.push('typecheck');
  if (plan.vitestMode !== 'none') plan.checks.push(`vitest:${plan.vitestMode}`);
  if (plan.runBuild) plan.checks.push('build');
  if (plan.runCargoTest) plan.checks.push('cargo:test');
  if (plan.runLicenseCheck) plan.checks.push('license:check');
  if (plan.runLint) plan.checks.push('lint');
  if (plan.runProvenanceTests) plan.checks.push('script-test-manifest');
  plan.nativeGates.forEach(gate => { plan.checks.push(`native:${gate.id}`); });
  const allChecks = ['vitest', 'typecheck', 'cargo:test', 'build', 'license:check', 'script-test-manifest', 'lint', 'native-gates'];
  plan.skippedChecks = allChecks.filter(name => !plan.checks.some(check => check === name || check.startsWith(`${name}:`) || (name === 'native-gates' && check.startsWith('native:'))));
  if (files.length > 0) {
    if (unclassified.length || plan.vitestMode === 'full' || plan.runCargoTest) plan.riskTier = 'Full';
    else if (plan.checks.length === 0) plan.riskTier = 'None';
    else if (plan.vitestMode === 'files' && !plan.runLicenseCheck && !plan.runProvenanceTests && !plan.runLint && plan.nativeGates.length === 0) plan.riskTier = 'Direct';
    else plan.riskTier = 'Related';
  }
  if (unclassified.length) plan.escalationReasons.push(`未分类路径按最宽范围验证：${unclassified.slice(0, 5).join(', ')}${unclassified.length > 5 ? ' …' : ''}`);
  if (plan.riskTier === 'Full') plan.escalationReasons.push('高风险配置、依赖、全局测试环境、共享门禁或安全边界要求完整验证');
  if (plan.riskTier === 'Related') plan.escalationReasons.push('产品文件或定向门禁存在依赖影响范围');
  if (plan.riskTier === 'None') plan.escalationReasons.push('仅文档或仓库元数据改动，没有需要执行的检查');
  if (plan.notes.some(note => note.includes('不能单独试跑'))) plan.escalationReasons.push('门禁脚本缺少独立运行所需语料，已安全跳过并提示完整入口');
  return plan;
}

/** 上次构建记下的原生输入与现在的原生输入是否一致（任一侧缺文件、散列不同都不一致；没有记录按不一致算）。 */
export function nativeInputsChanged(built, current) {
  if (!built || !current) return true;
  for (const [file, sha] of current) if (built.get(file) !== sha) return true;
  for (const file of built.keys()) if (!current.has(file)) return true;
  return false;
}

/**
 * 隔离壳该怎么处理：'none'（原样复用）| 'frontend-only'（秒级热更前端）| 'rebuild'（重编 fast-dev 壳）。
 * 能热更的前提：清单是 fast-dev、上次构建没失败（失败的构建会把旧 exe 留在清单里，热更一次就把 failed 洗成 dev-only）、exe 在、
 * 原生输入没变。
 */
export function chooseBuildAction(plan, manifest, { nativeChanged, exeExists }) {
  if (plan.nativeGates.length === 0) return 'none';
  if (plan.buildMode === 'fast-dev-rust') return 'rebuild';
  if (nativeChanged || !exeExists) return 'rebuild';
  if (plan.buildMode === 'none') return 'none';
  const usable = manifest?.mode === 'fast-dev' && manifest.status !== 'failed';
  return usable ? 'frontend-only' : 'rebuild';
}

export function detectChangedFiles(baseRef, { lastCommit = false } = {}) {
  const git = args => execFileSync('git', ['-c', 'core.quotePath=false', ...args], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true }).trim();
  if (baseRef) {
    return git(['diff', '--name-only', `${baseRef}...HEAD`]).split(/\r?\n/).filter(Boolean);
  }
  const unstaged = git(['diff', '--name-only', 'HEAD']).split(/\r?\n/).filter(Boolean);
  const untracked = git(['ls-files', '--others', '--exclude-standard']).split(/\r?\n/).filter(Boolean);
  const working = [...new Set([...unstaged, ...untracked])];
  if (working.length > 0) return working;
  if (lastCommit) return git(['diff', '--name-only', 'HEAD~1..HEAD']).split(/\r?\n/).filter(Boolean);
  return [];
}

/** 此刻工作区的原生输入：路径 → sha256（读不到的记 null）。只哈希进二进制与随包资源的那几百个文件。 */
function nativeInputsNow() {
  const names = execFileSync('git', ['-c', 'core.quotePath=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 }).split('\0').filter(isNativeBuildInput);
  const current = new Map();
  for (const file of new Set(names)) {
    try { current.set(file, crypto.createHash('sha256').update(fs.readFileSync(path.join(REPO_ROOT, file))).digest('hex')); }
    catch { current.set(file, null); }
  }
  return current;
}

/** 上次隔离构建记下的原生输入；清单里没有逐文件记录（旧版清单）时返回 null。 */
function nativeInputsOf(manifest) {
  const files = manifest?.sourceAfter?.files;
  if (!Array.isArray(files)) return null;
  return new Map(files.filter(item => isNativeBuildInput(String(item.path).replaceAll('\\', '/'))).map(item => [String(item.path).replaceAll('\\', '/'), item.sha256 ?? null]));
}

function readManifest(manifestPath) {
  try { return JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { return null; }
}

function execStep(label, command, args, extraEnv = {}) {
  console.log(`\n▶ ${label}\n  $ ${command} ${args.join(' ')}`);
  const started = Date.now();
  const res = spawnSync(command, args, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    windowsHide: true,
    env: { ...process.env, ...extraEnv },
  });
  const sec = ((Date.now() - started) / 1000).toFixed(1);
  if (res.status !== 0) {
    console.error(`✖ 失败: ${label} (${sec}s, exit=${res.status})`);
    if (activePlan) {
      // 契约：选中的检查失败或跑不起来，计划绝不能报 passed
      activePlan.status = 'failed';
      console.error(`状态: ${activePlan.status}`);
    }
    process.exit(res.status ?? 1);
  }
  console.log(`✔ 通过: ${label} (${sec}s)`);
}

/** 正在执行的计划：execStep 失败时据此把状态写成 failed（契约：失败的检查绝不能报 passed）。 */
let activePlan = null;

if (process.argv[1] && path.resolve(process.argv[1]) === THIS_FILE) {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const fullUnit = argv.includes('--full-unit');
  let baseRef = null;
  let manualFiles = null;
  let lastCommit = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--base') baseRef = argv[++i];
    else if (argv[i] === '--files') manualFiles = (argv[++i] ?? '').split(',');
    else if (argv[i] === '--last-commit') lastCommit = true;
  }

  if (baseRef && lastCommit) {
    console.error('不能同时使用 --base 与 --last-commit');
    process.exit(2);
  }
  const source = manualFiles ? 'manual list' : baseRef ? 'explicit base range' : lastCommit ? 'explicit last-commit replay' : 'worktree';
  let changed;
  try {
    changed = manualFiles ?? detectChangedFiles(baseRef, { lastCommit });
  } catch (error) {
    console.error(`无法读取变更范围 ${baseRef ?? '工作区'}：${error.message}`);
    process.exit(2);
  }
  const historyMode = manualFiles ? 'manual' : baseRef ? 'explicit base' : lastCommit ? 'explicit replay' : 'worktree';
  const plan = computeImpactPlan(changed, { fullUnit, source, baseReference: baseRef ?? (lastCommit ? 'HEAD~1..HEAD' : null), historyMode, fileExists: file => fs.existsSync(path.join(REPO_ROOT, file)) });
  const runDir = process.env.ZIEDIT_GATE_RUN_DIR ? path.resolve(process.env.ZIEDIT_GATE_RUN_DIR) : workDir('gates-run');
  const manifestPath = path.join(runDir, 'native-gate-build/gate-build.json');
  const manifest = readManifest(manifestPath);
  const nativeChanged = nativeInputsChanged(nativeInputsOf(manifest), nativeInputsNow());
  const action = chooseBuildAction(plan, manifest, { nativeChanged, exeExists: Boolean(manifest?.exe && fs.existsSync(manifest.exe)) });

  console.log('=== 增量测试与门禁计划（改哪测哪，拒绝全量陪跑） ===');
  console.log(`改动文件 (${plan.files.length}): ${plan.files.slice(0, 12).join(', ')}${plan.files.length > 12 ? ' ...' : ''}`);
  console.log(`来源: ${plan.source}${plan.baseReference ? ` | 基准: ${plan.baseReference}` : ''} | 历史模式: ${plan.historyMode}`);
  console.log(`风险层级: ${plan.riskTier}`);
  console.log(`执行检查: ${plan.checks.length ? plan.checks.join(', ') : plan.files.length ? '无（仅文档或仓库元数据改动）' : '无（干净工作区）'}`);
  console.log(`跳过检查: ${plan.skippedChecks.length ? plan.skippedChecks.join(', ') : '无'}`);
  console.log(`升级原因: ${plan.escalationReasons.length ? plan.escalationReasons.join('；') : '无'}`);
  console.log(`状态: ${plan.status}`);
  console.log(`命中能力域 (${plan.domains.length}): ${plan.domains.length ? plan.domains.join(', ') : '无产品域变更'}`);
  console.log(`L0 快检: tsc=${plan.runTypecheck} | vitest=${plan.vitestMode}${plan.vitestTargets.length ? `(${plan.vitestTargets.length})` : ''} | cargo=${plan.runCargoTest} | build=${plan.runBuild} | license=${plan.runLicenseCheck} | lint=${plan.runLint} | provenance=${plan.runProvenanceTests}`);
  console.log(`隔离构建动作: ${action}（原生输入${nativeChanged ? '已' : '未'}变化）`);
  console.log(`定向原生门禁 (${plan.nativeGates.length}): ${plan.nativeGates.length ? plan.nativeGates.map(g => g.id).join(', ') : '无需运行原生门禁'}`);
  const skippedNotice = formatNonWin32SkippedNativeGates(plan.nativeGates, process.platform);
  if (skippedNotice) console.log(skippedNotice);
  for (const note of plan.notes) console.log(`提示: ${note}`);

  if (dryRun) process.exit(0);

  activePlan = plan;
  plan.status = 'running';
  console.log(`\n状态: ${plan.status}`);
  if (plan.runTypecheck) execStep('TypeScript 类型检查', process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit']);
  if (plan.vitestMode === 'full') {
    execStep('前端全量单元测试 (Vitest)', process.execPath, ['node_modules/vitest/vitest.mjs', 'run']);
  } else if (plan.vitestMode === 'files') {
    execStep('前端指定单元测试 (Vitest)', process.execPath, ['node_modules/vitest/vitest.mjs', 'run', ...plan.vitestTargets]);
  } else if (plan.vitestMode === 'related') {
    execStep('前端关联单元测试 (Vitest related)', process.execPath, ['node_modules/vitest/vitest.mjs', 'related', ...plan.vitestTargets, '--run', '--passWithNoTests']);
  }
  if (plan.runBuild) {
    const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    execStep('前端生产构建', process.execPath, [npmCli, 'run', 'build']);
  }
  if (plan.runCargoTest) execStep('Rust 单元测试', 'cargo', ['test', '--manifest-path', 'src-tauri/Cargo.toml']);
  if (plan.runLicenseCheck) execStep('开源许可证核验', process.execPath, ['scripts/verify-license-compliance.mjs']);
  if (plan.runLint) execStep('Lint 告警基线', process.execPath, ['scripts/check-lint-baseline.mjs']);
  if (plan.runProvenanceTests) execStep('构建溯源与验收契约单测', process.execPath, ['--test', ...SCRIPT_TEST_FILES]);

  if (plan.nativeGates.length > 0 && process.platform === 'win32') {
    // 跑原生门禁前先清掉自建的陈旧隔离 profile：每次门禁新建一份、不清理会堆到上千个目录并耗尽磁盘
    try {
      const { sweepGateProfiles } = await import('./gate-lib.mjs');
      const swept = sweepGateProfiles();
      if (swept.removed) console.log(`已清理 ${swept.removed} 个陈旧的门禁隔离 profile`);
    } catch {}
    if (action === 'rebuild') {
      execStep('首次构建/更新 fast-dev 隔离壳', process.execPath, ['tests/gates/prepare-gate-build.mjs', '--build', '--fast-dev', '--refresh', ...(plan.runTypecheck ? ['--skip-tsc'] : [])]);
    } else if (action === 'frontend-only') {
      execStep('前端秒级热更（0 秒 Rust 编译）', process.execPath, ['tests/gates/prepare-gate-build.mjs', '--frontend-only', ...(plan.runTypecheck ? ['--skip-tsc'] : [])]);
    }

    // 共享语料由生成脚本落在运行目录：首次运行或换过工作目录时还不存在，不先补齐门禁会以「语料缺失」判负——
    // 那量的是环境不是产品。语料齐全就跳过，日常增量不被重新生成（约一分半）拖慢。
    const corpus = path.join(runDir, 'corpus');
    if (['dense-500k.md', 'mixed-100k.md'].some(name => !fs.existsSync(path.join(corpus, name)))) {
      execStep('门禁共享语料生成（首次运行或工作目录变更后）', process.execPath, ['tests/gates/gen-corpus.mjs']);
    }
    if (['single-js-400k.md', 'single-table-400k.md', 'repeated-6001.md'].some(name => !fs.existsSync(path.join(corpus, name)))) {
      execStep('视口窗口语料生成（首次运行或工作目录变更后）', process.execPath, ['tests/gates/gen-md-surfaces-corpus.mjs']);
    }
    for (const gate of plan.nativeGates) {
      const resolvedArgs = gate.args.map(a => a.startsWith('corpus/') ? path.join(runDir, a) : a);
      if (gate.script !== 'run-all.mjs' && gate.script !== 'gate-scroll-position.mjs') {
        resolvedArgs.push(path.join(runDir, 'results', `impacted-${gate.id.replaceAll(':', '-')}.json`));
      }
      execStep(`定向门禁 [${gate.id}] ${gate.label}`, process.execPath, [path.join(GATES_DIR, gate.script), ...resolvedArgs], gate.env);
    }
    plan.status = 'passed';
    console.log(`\n状态: ${plan.status}`);
    console.log('\n✔ 增量验证全部完成。');
  } else if (skippedNotice) {
    plan.status = 'passed';
    console.log(`\n状态: ${plan.status}`);
    console.log(`\n${skippedNotice}`);
    console.log('✔ 非 Windows 检查完成（上述 Windows 专属原生门禁已显式标记 SKIPPED）。');
  } else {
    plan.status = 'passed';
    console.log(`\n状态: ${plan.status}`);
    console.log('\n✔ 增量验证全部完成。');
  }
}
