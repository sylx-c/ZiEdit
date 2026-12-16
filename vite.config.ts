import { defineConfig } from "vite";
import os from "node:os";
import process from "node:process";
import { execFileSync, execSync } from "node:child_process";
import tauriConf from "./src-tauri/tauri.conf.json" with { type: "json" };
import { syncPdfjsAssets } from "./scripts/sync-pdfjs-assets.mjs";
import { syncMathFont } from "./scripts/sync-math-font.mjs";
import { codeMirrorParserBudget } from "./scripts/codemirror-parser-budget.mjs";
import { licenseBuildInventory } from "./scripts/license-build-inventory.mjs";
const host = process.env.TAURI_DEV_HOST;

/** 构建标识（001 规则 30 版本口径）：短 SHA 取自 git，非 git 环境回退 "unknown"；工作树有改动加 "-dirty" */
function gitSha(): string {
  try {
    const sha = execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
    const dirty = execSync("git status --porcelain", { encoding: "utf8" }).trim() !== "";
    return dirty ? `${sha}-dirty` : sha;
  } catch {
    return "unknown";
  }
}

// https://vite.dev/config/
export default defineConfig(() => ({
  // 生产构建同步离线资产并执行字体/许可门禁（dev 模式跳过阻塞扫描；build-verified 已预检时去重）。
  plugins: [
    licenseBuildInventory(process.cwd()),
    codeMirrorParserBudget(),
    {
      // PDF 资源由本地依赖生成，干净检出后开发服务器也需要这份离线数据。
      name: 'dev-pdf-assets',
      apply: 'serve',
      buildStart() {
        if (!process.env.VITEST) syncPdfjsAssets();
      },
    },
    {
      name: 'sync-offline-assets',
      apply: 'build',
      buildStart() {
        if (process.env.VITEST) return;
        syncPdfjsAssets();
        syncMathFont();
        if (process.env.ZIEDIT_PREFLIGHT_VERIFIED !== '1') {
          execFileSync(process.execPath, ['scripts/verify-font-licenses.mjs'], { stdio: 'inherit' });
          if (process.env.ZIEDIT_CHANNEL === 'release') {
            execFileSync(process.execPath, ['scripts/verify-license-compliance.mjs'], { stdio: 'inherit' });
          }
        }
      },
    },
  ],
  // 开发态也经过同一预算补丁，不能由依赖预打包绕开 transform。
  optimizeDeps: {
    entries: ['index.html'],
    // @codemirror/language 由 budget 补丁改写源码，必须走源码管线（不预打包）；@lezer/common 必须与它同实例：
    // 一旦解析器底层分两套实例（预打包一套、源码一套），节点属性编号互相撞车，源码高亮整体失效
    // （报「tags is not iterable」）。其余核心包与语言包启动时一次预打包，避免运行中分批。
    exclude: ['@codemirror/language', '@lezer/common'],
    include: ['@codemirror/state', '@codemirror/view', '@codemirror/search', '@codemirror/commands', '@codemirror/autocomplete',
      '@codemirror/lang-json', '@codemirror/lang-javascript', '@codemirror/lang-yaml', '@codemirror/lang-xml', '@codemirror/lang-html',
      '@codemirror/lang-css', '@codemirror/lang-cpp', '@codemirror/lang-python', '@codemirror/lang-rust', '@codemirror/lang-java',
      '@codemirror/lang-sql', '@codemirror/lang-markdown'],
  },
  // 版本号单一来源 = tauri.conf.json（001 规则 30 关于对话框：Web 开发模式回退此构建期注入值）
  // 构建渠道：ZIEDIT_CHANNEL=release 为正式版，缺省为开发版（dev）
  define: {
    __APP_VERSION__: JSON.stringify(tauriConf.version),
    __GIT_SHA__: JSON.stringify(gitSha()),
    __BUILD_DATE__: JSON.stringify(new Date().toISOString().slice(0, 10)),
    __BUILD_CHANNEL__: JSON.stringify(process.env.ZIEDIT_CHANNEL === "release" ? "release" : "dev"),
  },
  // 验收测试按功能组命名放 tests/
  test: {
    maxWorkers: process.env.CI ? 4 : Math.max(4, Math.min(8, os.availableParallelism() - 2)),
    // 重型 JSDOM / ProseMirror 套件在并行运行或较慢机器上会超过 5s 默认超时被误杀；
    // 统一放宽到 15s（用例自身的挂起仍会失败，只是不再被默认值提前掐断）。
    // 云端 CI 的 runner 核少且与其它作业并行，同一批重型用例比本机慢 3–5 倍，15 秒会把真实工作量当成挂起掐断；
    // 只在 CI 把上限放宽到 60 秒——真正的挂起照样会失败，用例的断言一条不变
    testTimeout: process.env.CI ? 60_000 : 15000,
    setupFiles: ["tests/setup.ts"],
    // vmThreads 的外部依赖链接竞态：两个首次求值的内联模块并发链接同一个外部依赖（如 @codemirror/state）时，
    // 其中一方会在该 vm 模块仍处于 linking 的窗口取命名空间，抛 ERR_VM_MODULE_STATUS / ERR_VM_MODULE_LINK_FAILURE
    // ——表现为「View companion bindings failed to load」，撤销深度 / Markdown 格式命令 / 图片模块停在占位实现。
    // CodeMirror / Lezer 系列改为内联，由模块运行器统一链接与缓存，不再走外部 vm 模块。
    server: { deps: { inline: [/@codemirror\//, /@lezer\//] } },
    // 仅放行 styles.css 的 ?raw 原文读取（spacing-contract 契约绑定测试）；
    // 其余 CSS 导入仍按默认置空，不影响既有测试。
    css: { include: [/styles\.css\?raw/] },
    // 绝大部分套件走 vmThreads 复用 VM 上下文（把 200+ 文件 JSDOM 冷启从 ~300s 压到 ~5s）；
    // 动态 import('pdfjs-dist/legacy/build/pdf.mjs') + vi.mock 的 2 个 PDF 套件保留 threads 测试池以保证 mock 语义一致。
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          pool: "vmThreads",
          include: ["src/**/*.test.ts", "tests/**/*.test.ts"],
          exclude: ["tests/ac-011-pdf-pager.test.ts", "tests/ac-018-pdf-textlayer.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "pdf-dynamic-mock",
          pool: "threads",
          include: ["tests/ac-011-pdf-pager.test.ts", "tests/ac-018-pdf-textlayer.test.ts"],
        },
      },
    ],
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  worker: { format: 'es' as const },
  build: {
    // 代码分割：把大体积第三方依赖拆为独立 chunk，避免单 chunk 超阈值警告、改善缓存与首屏
    // 解析器语言包由 highlight.ts / edit.ts 按需动态导入；不要把 lang-* 强行合并到
    // 常驻 codemirror chunk，否则任一种语言首次着色都会下载全部语法包。
    // @lezer 同理：common/lr/highlight 是编辑器核心依赖（随 codemirror chunk 常驻），
    // 其余 11 个是各语言的解析器数据（真正的大头），必须跟随 lang-* 的动态导入分块。
    rollupOptions: {
      output: {
        codeSplitting: {
          groups: [
            // 两套内核共用的键名表单独分包，避免渲染面通过键盘映射加载整个源码编辑器。
            { name: 'keyname', test: /node_modules[\\/]w3c-keyname[\\/]/, priority: 1 },
            { name: 'prosemirror', test: /node_modules[\\/]prosemirror-/ },
            { name: 'codemirror', test: /node_modules[\\/](?:@codemirror[\\/](?!lang-)|@lezer[\\/](?:common|lr|highlight)[\\/])/ },
          ],
        },
      },
    },
    // 恢复默认 500KB 告警阈值（此前 900 掩盖了 865KB 的大 chunk）——诚实告警，大块留给汇聚构建验证
  },
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      // 本地工作目录（隔离的门禁构建、历史整仓副本；位置见 scripts/work-dir.mjs）与版权源码归档
      // 不参与开发热更新，避免递归监听成千上万个文件拖住首屏加载。
      ignored: ['**/src-tauri/**', '**/.ziedit-work/**', '**/docs/tmp/**', '**/compliance/**'],
    },
  },
}));
