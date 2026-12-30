import { required } from '../required';
import { describe, expect, it } from 'vitest';
import { chooseBuildAction, computeImpactPlan, formatNonWin32SkippedNativeGates, isNativeBuildInput, nativeInputsChanged, NAV_FAST_ENV } from './run-impacted.mjs';

describe('run-impacted 增量门禁路由（改哪测哪，拒绝全量陪跑）', () => {
  it('输出稳定的验证计划契约并把干净工作区表示为空计划', () => {
    const clean = computeImpactPlan([], { source: 'worktree', historyMode: 'worktree' });
    expect(clean).toMatchObject({ files: [], source: 'worktree', historyMode: 'worktree', riskTier: 'None', status: 'planned' });
    expect(clean.checks).toEqual([]);
    expect(clean.skippedChecks).toContain('vitest');
    const source = computeImpactPlan(['src/text-view/view.ts'], { source: 'manual list', historyMode: 'manual' });
    expect(source).toMatchObject({ source: 'manual list', riskTier: 'Related' });
    expect(source.checks).toEqual(expect.arrayContaining(['vitest:related', 'typecheck', 'native:recovery']));
    expect(source.escalationReasons.length).toBeGreaterThan(0);
  });

  it('把脚本、文档、许可材料和静态资源分到最小检查范围', () => {
    expect(computeImpactPlan(['docs/CHANGELOG.md']).checks).toEqual([]);
    expect(computeImpactPlan(['scripts/gate-state.mjs']).vitestMode).toBe('none');
    expect(computeImpactPlan(['public/third-party-licenses/README.md'])).toMatchObject({ runLicenseCheck: true, runVitest: false, runTypecheck: false });
    expect(computeImpactPlan(['public/fonts/JetBrainsMono-Regular.woff2'])).toMatchObject({ runLicenseCheck: true, runVitest: false, runTypecheck: false, riskTier: 'Related' });
    expect(computeImpactPlan(['tests/setup.ts']).riskTier).toBe('Full');
  });

  it('静态资源与产品源码同批改动时，静态资源分支不压低源码选出的关联测试；checks 顺序即执行顺序', () => {
    const mixed = computeImpactPlan(['src/text-view/view.ts', 'public/fonts/JetBrainsMono-Regular.woff2']);
    expect(mixed).toMatchObject({ vitestMode: 'related', runVitest: true, runTypecheck: true, runLicenseCheck: true });
    expect(mixed.vitestTargets).toEqual(['src/text-view/view.ts']);
    expect(mixed.checks.indexOf('typecheck')).toBeLessThan(mixed.checks.indexOf('vitest:related'));
    expect(mixed.checks.indexOf('license:check')).toBeLessThan(mixed.checks.findIndex(check => check.startsWith('native:')));
  });

  it('CI 工作流改动带上断言它的契约单测；构建溯源脚本按发版脚本走全量', () => {
    expect(computeImpactPlan(['.github/workflows/ci.yml'])).toMatchObject({ vitestMode: 'files', vitestTargets: ['tests/gates/ci-validation-tiers.test.ts'], riskTier: 'Direct' });
    expect(computeImpactPlan(['scripts/build-provenance.mjs'])).toMatchObject({ vitestMode: 'full', runProvenanceTests: true, riskTier: 'Full' });
  });

  it('分类失败 fail-closed：任何分支都没接住的路径按最宽范围验证并说明原因；文档与仓库元数据是 None 层的空计划', () => {
    const unknown = computeImpactPlan(['strange/unclassifiable.xyz']);
    expect(unknown).toMatchObject({ riskTier: 'Full', vitestMode: 'full', runTypecheck: true });
    expect(unknown.escalationReasons.join('；')).toContain('未分类路径');
    const docs = computeImpactPlan(['README.en.md', 'CONTRIBUTING.md', 'SECURITY.md', '.gitignore', '.github/PULL_REQUEST_TEMPLATE.md']);
    expect(docs).toMatchObject({ riskTier: 'None', checks: [], vitestMode: 'none', runTypecheck: false });
    expect(docs.skippedChecks).toContain('vitest');
  });

  it('仓库里其余路径各有归属：官网素材与工具链过许可核验，biome 配置跑 lint 基线，测试 tsconfig 走全量', () => {
    expect(computeImpactPlan(['website/site.js'])).toMatchObject({ runLicenseCheck: true, runVitest: false, riskTier: 'Related' });
    expect(computeImpactPlan(['tools/stackback-compat/index.cjs'])).toMatchObject({ runLicenseCheck: true, vitestMode: 'full', riskTier: 'Full' });
    expect(computeImpactPlan(['biome.jsonc'])).toMatchObject({ runLint: true, vitestMode: 'none', checks: ['lint'], riskTier: 'Related' });
    expect(computeImpactPlan(['tsconfig.test.json'])).toMatchObject({ runTypecheck: true, vitestMode: 'full', runBuild: true, riskTier: 'Full' });
  });

  it('仅修改文档或规格时不触发任何原生构建或原生门禁（带 .test.ts 后缀的文档路径也不例外）', () => {
    const plan = computeImpactPlan(['AGENTS.md', 'specs/009-markdown-heavy-doc-responsiveness/tasks.md', 'docs/CHANGELOG.md', 'docs/x.test.ts']);
    expect(plan.buildMode).toBe('none');
    expect(plan.nativeGates).toEqual([]);
    expect(plan.runVitest).toBe(false);
    expect(plan.runTypecheck).toBe(false);
    expect(plan.runProvenanceTests).toBe(false);
    // 空列表：什么都不跑
    expect(computeImpactPlan([])).toMatchObject({ files: [], runVitest: false, runTypecheck: false, runLicenseCheck: false, runProvenanceTests: false, nativeGates: [], buildMode: 'none' });
  });

  it('路径归一与去重：反斜杠、./ 前缀、重复项按同一文件计', () => {
    const plan = computeImpactPlan(['.\\src\\markdown-view\\math-worker\\math-worker.ts', './src/markdown-view/math-worker/math-worker.ts', 'src/markdown-view/math-worker/math-worker.ts']);
    expect(plan.files).toEqual(['src/markdown-view/math-worker/math-worker.ts']);
    expect(plan.nativeGates.map(g => g.id)).toEqual(['math-worker']);
    expect(plan.buildMode).toBe('frontend-only');
  });

  it('Rust、随包渲染器、tests/ 与 tests/gates 单测的路由：Rust 改动跑 cargo 并映射到对应门禁；随包渲染器改动跑许可核验；tests/ 下的单测只走 vitest', () => {
    const rust = computeImpactPlan(['src-tauri/src/commands/recovery.rs']);
    expect(rust).toMatchObject({ runCargoTest: true, buildMode: 'fast-dev-rust', runVitest: false });
    expect(rust.nativeGates.map(g => g.id)).toContain('recovery');
    const kinds = computeImpactPlan(['src-tauri/src/commands/kind_detect.rs']);
    expect(kinds.nativeGates.map(g => g.id)).toContain('release-formats');
    const renderers = computeImpactPlan(['public/renderers/mathjax/startup.js']);
    expect(renderers).toMatchObject({ runLicenseCheck: true, runTypecheck: true, runVitest: true, buildMode: 'frontend-only' });
    expect(renderers.nativeGates.map(g => g.id)).toEqual(['math-worker']); // 线程与主线程共用这份组件：核对两侧仍逐像素一致
    expect(computeImpactPlan(['public/renderers/font/STIXTwoMath-Regular.woff2']).nativeGates.map(g => g.id)).toEqual(['math-worker']);
    // 阅读面外壳与内核：视口窗口在这里接入阅读面，改了要带上窗口相关的快速门禁
    for (const file of ['src/markdown-view/pm/view.ts', 'src/markdown-view/pm/kernel.ts']) {
      expect(computeImpactPlan([file]).nativeGates.map(g => g.id), file).toEqual(expect.arrayContaining(['window-editing', 'surfaces:dense-500k']));
    }
    for (const file of ['tests/gates/gate-criteria.test.ts', 'tests/gates/run-impacted.test.ts', 'tests/ac-018-code-nodeview.test.ts']) {
      expect(computeImpactPlan([file]), file).toMatchObject({ runVitest: true, buildMode: 'none', nativeGates: [] });
    }
    const license = computeImpactPlan(['THIRD-PARTY-NOTICES.md']);
    expect(license).toMatchObject({ runLicenseCheck: true, buildMode: 'none', nativeGates: [] });
  });

  it('远程图片策略的六个文件任一改动都带上真实界面门禁（与常规门禁叠加）；只改门禁脚本本身则只试跑它', () => {
    for (const file of [
      'src/shell/adapters/remote-image-prompt.ts', 'src/shell/adapters/text-markdown-adapters.ts', 'src/shell/settings.ts',
      'src/markdown-view/local-image.ts', 'src/markdown-view/pm/clipboard.ts', 'src/markdown-view/pm/nodeviews/image.ts',
    ]) {
      const plan = computeImpactPlan([file]);
      expect(plan.nativeGates.map(g => g.id), file).toContain('remote-images');
      const gate = required(plan.nativeGates.find(g => g.id === 'remote-images'));
      expect([gate.script, gate.args]).toEqual(['run-all.mjs', ['remote-images']]);
    }
    // 叠加而不是替代：内核文件照旧带常规的 Markdown 门禁
    expect(computeImpactPlan(['src/markdown-view/pm/nodeviews/image.ts']).nativeGates.map(g => g.id)).toEqual(expect.arrayContaining(['remote-images', 'md-editing', 'md-navigation']));
    expect(computeImpactPlan(['src/markdown-view/pm/nodeviews/code.ts']).nativeGates.map(g => g.id)).not.toContain('remote-images');
    expect(computeImpactPlan(['tests/gates/gate-remote-images.mjs'])).toMatchObject({ buildMode: 'none', nativeGates: [expect.objectContaining({ id: 'self:gate-remote-images.mjs', script: 'gate-remote-images.mjs' })] });
  });

  it('仅修改门禁脚本本身时 0 秒重编产品，只试跑被修改的那一个门禁', () => {
    const plan = computeImpactPlan(['tests/gates/gate-md-window-editing.mjs']);
    expect(plan.buildMode).toBe('none');
    expect(plan.nativeGates.map(g => g.id)).toEqual(['self:gate-md-window-editing.mjs']);
    expect(plan.nativeGates[0]?.script).toBe('gate-md-window-editing.mjs');
    // audit/ 等子目录里的门禁：试跑路径带子目录，不能只传文件名
    const audit = computeImpactPlan(['tests/gates/audit/gate-audit-controls-actions.mjs']);
    expect(audit.nativeGates.map(g => g.id)).toEqual(['self:gate-audit-controls-actions.mjs']);
    expect(audit.nativeGates[0]?.script).toBe('audit/gate-audit-controls-actions.mjs');
  });

  it('修改公式后台线程时走 frontend-only 快更，且只跑 math-worker 门禁（不跑 20 分钟写作与全矩阵）', () => {
    const plan = computeImpactPlan(['src/markdown-view/math-worker/math-worker.ts']);
    expect(plan.buildMode).toBe('frontend-only');
    expect(plan.runTypecheck).toBe(true);
    expect(plan.runVitest).toBe(true);
    expect(plan.nativeGates.map(g => g.id)).toEqual(['math-worker']);
  });

  it('修改视口窗口代码时走 frontend-only 快更，只跑窗口相关快速门禁与地图跳转取证（最小次数）', () => {
    const plan = computeImpactPlan(['src/markdown-view/pm/window/block-window.ts']);
    expect(plan.buildMode).toBe('frontend-only');
    // 010：窗口改动牵动地图远跳，带上导航门取证段（每态每目标 3 次 + 一次替身自检），不拉完整 20 次
    expect(plan.nativeGates.map(g => g.id)).toEqual(['nav:rail', 'window-fast', 'window-editing', 'surfaces:dense-500k']);
    const nav = required(plan.nativeGates.find(g => g.id === 'nav:rail'));
    expect(nav.env).toEqual({ ZIEDIT_NAV_ONLY: 'rail', ZIEDIT_NAV_REPEAT: '3', ZIEDIT_NAV_SELFCHECK: '2' });
  });

  it('010：修改右轨取样协议、缩略图组件、右轨宿主或各适配器时，命中导航门取证段；不拉写作与全矩阵', () => {
    for (const file of ['src/common/rail-surface.ts', 'src/common/rail-samples.ts', 'src/text-view/minimap.ts', 'src/shell/rail-host.ts', 'src/markdown-view/pm/rail-adapter.ts']) {
      const plan = computeImpactPlan([file]);
      expect(plan.buildMode, file).toBe('frontend-only');
      expect(plan.nativeGates.map(g => g.id), file).toContain('nav:rail');
      expect(plan.nativeGates.map(g => g.id), file).not.toContain('writing-20min');
    }
    // 旧文档阅读面：多格式门禁照旧，另加取证段
    const prose = computeImpactPlan(['src/prose-view/view.ts']);
    expect(prose.nativeGates.map(g => g.id).sort()).toEqual(['nav:rail', 'release-formats']);
    // 与右轨无关的源码改动不带取证段
    expect(computeImpactPlan(['src/shell/statusbar.ts']).nativeGates.map(g => g.id)).toEqual(['scroll-position']);
  });

  it('标尺模块、骨架与两份样式命中标尺定向门禁；被删除的门禁脚本不登记自检', () => {
    // 骨架、总样式、壳层精调样式与标尺模块：标尺与右轨交界的几何门禁（不牵动 20 分钟长稳写作）
    for (const file of ['src/shell/ruler.ts', 'index.html', 'src/styles.css', 'src/styles/02-chrome-layout.css', 'src/shell/workbench-refinement.css']) {
      const plan = computeImpactPlan([file]);
      if (file.startsWith('src/styles/')) expect(plan.vitestMode).toBe('full');
      expect(plan.nativeGates.map(g => g.id), file).toContain('ruler-rail');
      expect(plan.nativeGates.map(g => g.id), file).not.toContain('writing-20min');
      expect(plan.buildMode, file).toBe('frontend-only');
    }
    expect(computeImpactPlan(['src/shell/workbench-refinement.css']).nativeGates.map(g => g.id).sort()).toEqual(['ruler-rail', 'scroll-position']);
    // 门禁脚本随功能下线被删除：默认不查磁盘（纯函数），命令行传入存在性判断后不再登记自检
    const deleted = 'tests/gates/gate-ruler-rail.mjs';
    expect(computeImpactPlan([deleted])).toMatchObject({ buildMode: 'none', runVitest: false, runCargoTest: false });
    expect(computeImpactPlan([deleted]).nativeGates.map(g => g.id)).toEqual(['self:gate-ruler-rail.mjs']);
    expect(computeImpactPlan([deleted], { fileExists: () => false }).nativeGates).toEqual([]);
    // 只改一个仍在的门禁脚本：0 秒重编产品，只试跑该门禁验证脚本自身
    const gate = computeImpactPlan(['tests/gates/gate-md-navigation.mjs'], { fileExists: () => true });
    expect(gate).toMatchObject({ buildMode: 'none', runVitest: false });
    expect(gate.nativeGates.map(g => g.id)).toEqual(['self:gate-md-navigation.mjs']);
    expect(gate.nativeGates[0].args).toEqual(['corpus/navigation-headings.md']);
    // 与标尺无关的壳层改动照旧只带位置保持门禁
    expect(computeImpactPlan(['src/shell/statusbar.ts']).nativeGates.map(g => g.id)).toEqual(['scroll-position']);
  });

  it('修改单一大代码块视图时精准命中 single-js-400k 阅读面门禁', () => {
    const plan = computeImpactPlan(['src/markdown-view/pm/nodeviews/code.ts']);
    expect(plan.buildMode).toBe('frontend-only');
    expect(plan.nativeGates.map(g => g.id)).toEqual(['surfaces:single-js-400k']);
  });

  it('修改 PDF / Office 视图时只跑 release-formats，不跑任何 Markdown 大矩阵', () => {
    const plan = computeImpactPlan(['src/pdf-view/view.ts']);
    expect(plan.buildMode).toBe('frontend-only');
    expect(plan.nativeGates.map(g => g.id)).toEqual(['release-formats']);
  });

  it('CSV 恢复代码或专用量具改动触发一轮原生恢复门禁', () => {
    for (const file of [
      'src/csv-view/edit-session.ts', 'src/common/mode.ts',
      'src-tauri/src/commands/csv.rs', 'tests/gates/recovery-tables.mjs',
    ]) {
      expect(computeImpactPlan([file]).nativeGates.map(g => g.id)).toContain('recovery');
    }
    const together = computeImpactPlan(['src-tauri/src/file_engine/csv_edit.rs', 'tests/gates/gate-recovery.mjs', 'tests/gates/recovery-tables.mjs']);
    expect(together.nativeGates.filter(g => g.script === 'gate-recovery.mjs')).toHaveLength(1);
  });

  it('改共享量具 / 矩阵脚本 / 验收脚本 / 依赖清单都不会零验证：静态契约测试必跑，共享量具再加一个最便宜的原生冒烟', () => {
    const lib = computeImpactPlan(['tests/gates/gate-lib.mjs']);
    expect(lib.runVitest).toBe(true);
    expect(lib.buildMode).toBe('none');
    expect(lib.nativeGates.map(g => g.id)).toEqual(['smoke:navigation']);
    expect(lib.nativeGates[0].script).toBe('gate-md-navigation.mjs');
    // 改坏共享量具要到下次有人跑门禁才暴露——单测盯着这些文件的静态契约必须跟着跑
    for (const file of ['tests/gates/run-md-matrix.mjs', 'tests/gates/run-impacted.mjs', 'tests/gates/prepare-gate-build.mjs', 'tests/gates/run-release-native.mjs']) {
      const plan = computeImpactPlan([file]);
      expect(plan.runVitest, file).toBe(true);
      expect(plan.nativeGates, file).toEqual([]);
    }
    expect(computeImpactPlan(['tests/gates/gate-criteria.mjs']).nativeGates.map(g => g.id)).toEqual(['smoke:navigation']);
    expect(computeImpactPlan(['tests/gates/gate-state.mjs']).nativeGates.map(g => g.id)).toEqual(['smoke:navigation']);
    // 任何增量导航检查都带上快速采样参数，避免日常开发误跑发版级高重复采样
    const mdPlain = computeImpactPlan(['src/markdown-view/export-ir.ts']);
    expect(mdPlain.vitestMode).toBe('related');
    expect(mdPlain.vitestTargets).toEqual(['src/markdown-view/export-ir.ts']);
    expect(mdPlain.nativeGates.find(g => g.id === 'md-navigation')?.env).toEqual(NAV_FAST_ENV);
    expect(computeImpactPlan(['src/markdown-view/export-ir.ts'], { fullUnit: true }).vitestMode).toBe('full');
    expect(computeImpactPlan(['tests/ac-018-code-nodeview.test.ts'])).toMatchObject({ vitestMode: 'files', vitestTargets: ['tests/ac-018-code-nodeview.test.ts'] });
    expect(computeImpactPlan(['vite.config.ts']).vitestMode).toBe('full');
    expect(computeImpactPlan(['tests/setup.ts']).vitestMode).toBe('full');
    expect(computeImpactPlan(['tests/gates/gate-lib.mjs']).nativeGates[0]?.env).toEqual(NAV_FAST_ENV);
    expect(computeImpactPlan(['tests/gates/gate-md-navigation.mjs']).nativeGates[0]?.env).toEqual(NAV_FAST_ENV);

    const script = computeImpactPlan(['scripts/release-acceptance.mjs']);
    expect(script).toMatchObject({ runVitest: true, vitestMode: 'full', runProvenanceTests: true, nativeGates: [] });
    expect(computeImpactPlan(['package.json'])).toMatchObject({ runTypecheck: true, runVitest: true, runLicenseCheck: true });
    expect(computeImpactPlan(['package-lock.json'])).toMatchObject({ runTypecheck: true, runVitest: true, runLicenseCheck: true });
  });

  it('文档类路径即使带 .test.ts 后缀也不触发任何测试；text-view / compare-view / csv-view / batch_replace 均命中定向原生门禁；非 win32 显式输出 SKIPPED', () => {
    expect(computeImpactPlan(['docs/x.test.ts']).runVitest).toBe(false);
    const compare = computeImpactPlan(['src/compare-view/diff.ts']);
    expect(compare).toMatchObject({ runTypecheck: true, runVitest: true, buildMode: 'frontend-only', domains: ['compare'] });
    expect(compare.nativeGates.map(g => g.id)).toEqual(['release-formats']);

    const textEdit = computeImpactPlan(['src/text-view/view.ts']);
    expect(textEdit.domains).toEqual(['text-edit']);
    expect(textEdit.nativeGates.map(g => g.id)).toEqual(['recovery']);

    const searchReplace = computeImpactPlan(['src-tauri/src/file_engine/batch_replace.rs']);
    expect(searchReplace.domains).toEqual(['search-replace', 'recovery']);
    expect(searchReplace.nativeGates.map(g => g.id)).toEqual(['recovery']);

    const csv = computeImpactPlan(['src/csv-view/table.ts']);
    expect(csv.domains).toEqual(['csv', 'recovery']);
    expect(csv.nativeGates.map(g => g.id).sort()).toEqual(['recovery', 'release-formats']);

    // 非 Windows 平台跳过 Windows 专属原生门禁时必须显式打印 SKIPPED 清单
    expect(formatNonWin32SkippedNativeGates(csv.nativeGates, 'linux')).toMatch(/^SKIPPED \(non-win32 linux\): .*recovery.*release-formats/);
    expect(formatNonWin32SkippedNativeGates(csv.nativeGates, 'darwin')).toMatch(/^SKIPPED \(non-win32 darwin\): /);
    expect(formatNonWin32SkippedNativeGates(csv.nativeGates, 'win32')).toBeNull();
    expect(formatNonWin32SkippedNativeGates([], 'linux')).toBeNull();

    const probe = computeImpactPlan(['tests/gates/gate-walk-f.mjs']);
    expect(probe.nativeGates).toEqual([]);
    expect(probe.notes.some(note => note.includes('gate-walk-f.mjs') && note.includes('corpus'))).toBe(true);
    expect(computeImpactPlan(['tests/gates/run-impacted.test.ts']).runVitest).toBe(true);
  });

  it('任何改动都不会把 20 分钟写作、28 项矩阵或候选包拉进日常增量验证', () => {
    const heavy = /writing|run-md-matrix|run-release-native|build-verified/;
    const inputs = ['src/markdown-view/pm/window/block-window.ts', 'tests/gates/gate-lib.mjs', 'src-tauri/src/lib.rs', 'src/shell/app.ts', 'package.json', 'scripts/release-acceptance.mjs'];
    for (const input of inputs) for (const gate of computeImpactPlan([input]).nativeGates) expect(gate.script, `${input} → ${gate.script}`).not.toMatch(heavy);
  });

  it('同一脚本同一语料只跑一次：源码映射到的门禁与该门禁脚本的自检、共享量具冒烟与导航门禁不重复陪跑', () => {
    const plan = computeImpactPlan([
      'src/markdown-view/math-worker/math-worker.ts', 'tests/gates/gate-md-math-worker.mjs',
      'src/markdown-view/pm/nodeviews/code.ts', 'tests/gates/gate-md-surfaces.mjs',
      'tests/gates/gate-lib.mjs', 'src/markdown-view/pm/view.ts',
    ]);
    const ids = plan.nativeGates.map(g => g.id);
    expect(ids).toContain('math-worker');
    expect(ids).not.toContain('self:gate-md-math-worker.mjs');
    expect(ids).toContain('surfaces:single-js-400k');
    // gate-md-surfaces 的自检默认语料是 dense-500k：没有别的改动把它拉进来时，它自己仍然要跑
    expect(ids).toContain('self:gate-md-surfaces.mjs');
    // 共享量具的冒烟与导航门禁是同一次运行：先登记的那个留下（这里是冒烟），只跑一次
    expect(ids.filter(id => id === 'md-navigation' || id === 'smoke:navigation')).toHaveLength(1);
    expect(ids).toContain('md-editing');
    const runs = plan.nativeGates.map(g => `${g.script}|${g.args.join(',')}`);
    expect(new Set(runs).size).toBe(runs.length);
  });

  it('隔离壳的构建决策：只热更前端的前提是 fast-dev 壳、上次构建没失败、exe 在、Rust 与随包资源自上次构建后没变', () => {
    expect(isNativeBuildInput('src-tauri/src/lib.rs')).toBe(true);
    expect(isNativeBuildInput('src-tauri/tauri.conf.json')).toBe(true);
    expect(isNativeBuildInput('src-tauri/target/release/ziedit.exe')).toBe(false);
    expect(isNativeBuildInput('public/third-party-licenses/mathjax.txt')).toBe(true);
    expect(isNativeBuildInput('src/markdown-view/unicode-emojis.NOTICE.md')).toBe(true);
    expect(isNativeBuildInput('src/markdown-view/pm/view.ts')).toBe(false);
    expect(isNativeBuildInput('public/renderers/mathjax/LICENSE')).toBe(false);
    expect(nativeInputsChanged(new Map([['a', '1']]), new Map([['a', '1']]))).toBe(false);
    expect(nativeInputsChanged(new Map([['a', '1']]), new Map([['a', '2']]))).toBe(true);
    expect(nativeInputsChanged(new Map([['a', '1']]), new Map([['a', '1'], ['b', '1']]))).toBe(true); // 构建后新增的原生输入
    expect(nativeInputsChanged(new Map([['a', '1'], ['b', '1']]), new Map([['a', '1']]))).toBe(true); // 构建后被删掉
    expect(nativeInputsChanged(null, new Map())).toBe(true); // 旧清单没有逐文件记录：按不一致算
    const frontend = computeImpactPlan(['src/markdown-view/pm/nodeviews/code.ts']);
    const fresh = { mode: 'fast-dev', status: 'dev-only', exe: 'x' };
    expect(chooseBuildAction(frontend, fresh, { nativeChanged: false, exeExists: true })).toBe('frontend-only');
    expect(chooseBuildAction(frontend, { ...fresh, status: 'failed' }, { nativeChanged: false, exeExists: true })).toBe('rebuild');
    expect(chooseBuildAction(frontend, fresh, { nativeChanged: true, exeExists: true })).toBe('rebuild');
    expect(chooseBuildAction(frontend, fresh, { nativeChanged: false, exeExists: false })).toBe('rebuild');
    expect(chooseBuildAction(frontend, { mode: 'embedded', status: 'passed', exe: 'x' }, { nativeChanged: false, exeExists: true })).toBe('rebuild');
    expect(chooseBuildAction(frontend, null, { nativeChanged: true, exeExists: false })).toBe('rebuild');
    // 改了映射到原生门禁的 Rust 源码（恢复）：必须重编壳
    const rust = computeImpactPlan(['src-tauri/src/commands/recovery.rs']);
    expect(rust.buildMode).toBe('fast-dev-rust');
    expect(chooseBuildAction(rust, fresh, { nativeChanged: false, exeExists: true })).toBe('rebuild');
    // 没有映射到任何原生门禁的 Rust 改动只跑 cargo 单测，不碰壳
    expect(chooseBuildAction(computeImpactPlan(['src-tauri/src/lib.rs']), fresh, { nativeChanged: false, exeExists: true })).toBe('none');
    const scriptOnly = computeImpactPlan(['tests/gates/gate-md-window-editing.mjs']);
    expect(chooseBuildAction(scriptOnly, { mode: 'embedded', status: 'passed', exe: 'x' }, { nativeChanged: false, exeExists: true })).toBe('none');
    expect(chooseBuildAction(scriptOnly, { mode: 'embedded', status: 'passed', exe: 'x' }, { nativeChanged: true, exeExists: true })).toBe('rebuild');
    expect(chooseBuildAction(scriptOnly, null, { nativeChanged: false, exeExists: false })).toBe('rebuild');
    expect(chooseBuildAction({ ...scriptOnly, nativeGates: [] }, null, { nativeChanged: true, exeExists: false })).toBe('none');
  });
});
