import { defineConfig } from "vite";
// @ts-expect-error type error without @types/node package
import process from "node:process";
// @ts-expect-error type error without @types/node package
import { execSync } from "node:child_process";
import tauriConf from "./src-tauri/tauri.conf.json" with { type: "json" };
// @ts-expect-error 本项目未安装 Node 类型，脚本由 Vite 的 Node 环境执行。
import { syncPdfjsAssets } from "./scripts/sync-pdfjs-assets.mjs";
// @ts-expect-error 构建插件由 Vite 的 Node 环境执行。
import { syncMathFont } from "./scripts/sync-math-font.mjs";
// @ts-expect-error 构建插件由 Vite 的 Node 环境执行。
import { codeMirrorParserBudget } from "./scripts/codemirror-parser-budget.mjs";
// @ts-expect-error Build-time legal provenance plugin uses Node APIs.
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
  // (2026-10-29 ac-011) dev/build 均从同源 public 目录供应 PDF 解码资产。
  plugins: [licenseBuildInventory(process.cwd()), codeMirrorParserBudget(), { name: 'sync-offline-assets', buildStart() { syncPdfjsAssets(); syncMathFont(); execSync('node scripts/verify-font-licenses.mjs', { stdio: 'inherit' }); if (process.env.ZIEDIT_CHANNEL === 'release') execSync('node scripts/verify-license-compliance.mjs', { stdio: 'inherit' }); } }],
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
  // 验收测试按子 PRD 的 AC 编号命名放 tests/（目录契约）
  test: {
    maxWorkers: 4,
    // 重型 JSDOM / ProseMirror 套件在并行运行或较慢机器上会超过 5s 默认超时被误杀；
    // 统一放宽到 15s（用例自身的挂起仍会失败，只是不再被默认值提前掐断）。
    // 云端 CI 的 runner 核少且与其它作业并行，同一批重型用例比本机慢 3–5 倍，15 秒会把真实工作量当成挂起掐断；
    // 只在 CI 把上限放宽到 60 秒——真正的挂起照样会失败，用例的断言一条不变
    testTimeout: process.env.CI ? 60_000 : 15000,
    include: ["src/**/*.test.ts", "tests/**/*.test.ts"],
    setupFiles: ["tests/setup.ts"],
    // 仅放行 styles.css 的 ?raw 原文读取（spacing-contract 契约绑定测试）；
    // 其余 CSS 导入仍按默认置空，不影响既有测试。
    css: { include: [/styles\.css\?raw/] },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  worker: { format: 'es' },
  build: {
    // 代码分割：把大体积第三方依赖拆为独立 chunk，避免单 chunk 超阈值警告、改善缓存与首屏
    // 注意：本项目 Vite 8 底层为 rolldown，manualChunks 须为函数形式
    // 解析器语言包由 highlight.ts / edit.ts 按需动态导入；不要把 lang-* 强行合并到
    // 常驻 codemirror chunk，否则任一种语言首次着色都会下载全部语法包。
    // @lezer 同理：common/lr/highlight 是编辑器核心依赖（随 codemirror chunk 常驻），
    // 其余 11 个是各语言的解析器数据（真正的大头），必须跟随 lang-* 的动态导入分块。
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (id.includes('node_modules/@codemirror/lang-')) return undefined;
          const lezer = /node_modules\/@lezer\/([^/]+)/.exec(id);
          if (lezer && !['common', 'lr', 'highlight'].includes(lezer[1]!)) return undefined;
          if (id.includes('node_modules/@codemirror') || id.includes('node_modules/@lezer')) {
            return 'codemirror';
          }
          return undefined;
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
