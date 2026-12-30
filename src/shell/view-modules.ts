/**
 * 视图模块懒加载（性能 Pass 1）：TextView / EditView / ImageView / CsvView / CompareView / RichDocxView
 * 与 mdformat / imagehost / panels / @codemirror/commands 等重依赖离开首屏 chunk——首次挂载时动态 import
 * 并缓存模块 Promise（并发挂载共享同一加载）。
 * 构造器只通过懒加载结果取得。伴生数据与命令在模块加载后供菜单使用。

 * app.ts 与各壳层模块统一经 viewModules 读取模块内维护的同一份绑定（getter），不另存副本。
 * 依赖方向：app → view-modules → 各 *-view 模块（仅动态 import）；本模块不得静态 import 任何重依赖
 * （唯一静态依赖是 shell/chrome 的 flash：伴生绑定加载失败时要给用户提示）。
 * Markdown 渲染预览 / 即时渲染的 PM 内核不在这里：它由 view-router 在挂载分支里直接动态 import（../markdown-view/pm/view）。
 */
import { mimeOfPath, clipboardImageOf } from '../markdown-view/image-input';
import { flash } from './chrome';
import { background } from '../common/background';
import { t as $t } from '../common/i18n';
import type { MdFormatCmd } from '../markdown-view/md-commands';
import type { EditorState } from '@codemirror/state';
type TextViewModule = typeof import('../text-view/view');
type EditModule = typeof import('../text-view/edit');
type ImageViewModule = typeof import('../image-view/view');
type ImagehostModule = typeof import('../markdown-view/imagehost');
type MdFormatModule = typeof import('../markdown-view/mdformat');
type CsvModule = typeof import('../csv-view/table');
type RichDocxModule = typeof import('../docx-rich/view');
type PptxViewModule = typeof import('../pptx-view/view');
type ProseViewModule = typeof import('../prose-view/view');
type CompareModule = typeof import('../compare-view/view');
type PdfModule = typeof import('../pdf-view/view');
const notLoaded = (name: string): never => {
  throw new Error(`view module not loaded: ${name}`);
};

let EDIT_LIMIT = 10 * 1024 * 1024;
/** 停靠缓冲快照（随懒编辑模块伴生就位）：editor-buffer 已拆出 CodeMirror 依赖，壳层不得静态引入 */
let snapshotEditorBufferState: EditModule['snapshotEditorBufferState'] = (): EditorState => notLoaded('edit');
let HIGHLIGHT_LANGS: readonly string[] = [
  'JSON', 'JavaScript', 'TypeScript', 'Markdown', 'YAML', 'XML', 'HTML', 'CSS',
  'C', 'C++', 'Python', 'Rust', 'Java', 'SQL', 'Log', 'Go', 'Shell', 'Batch', 'PowerShell', 'Config',
];
type CommandsModule = typeof import('@codemirror/commands');
let undoDepth: CommandsModule['undoDepth'] = () => 0;
let redoDepth: CommandsModule['redoDepth'] = () => 0;
let runMdFormat: MdFormatModule['runMdFormat'] = () => notLoaded('mdformat');
let editMarkdownLink: MdFormatModule['editMarkdownLink'] = () => notLoaded('mdformat');
/** 排版命令清单的类型：加载前是空表（运行时按「是否为空」判断清单就位没有，所以不写成定长元组）。 */
export type MdCommandTable = readonly (readonly [MdFormatCmd, string])[];
let MD_INLINE_COMMANDS: MdCommandTable = [];
let MD_BLOCK_COMMANDS: MdCommandTable = [];
let xlsxRecordProvider: CsvModule['xlsxRecordProvider'] = () => notLoaded('csv');
let imagehostMod: ImagehostModule | null = null;
let bytesToBase64: ImagehostModule['bytesToBase64'] = () => notLoaded('imagehost');
let imagehostPromise: Promise<ImagehostModule> | null = null;
/** 模块 Promise 缓存「失败不缓存」：否则一次瞬时失败（分片加载超时、文件被占用）会沿同一 rejected Promise
 *  一路失败到重启——之后的粘贴/拖放图片、打开表格/文档都再没有恢复机会。 */
function resetOnFailure<T>(promise: Promise<T>, reset: () => void): Promise<T> {
  return promise.catch(error => {
    reset();
    throw error;
  });
}
/** 伴生绑定只影响辅助能力（不阻塞挂载），但失败不得无痕迹：留日志给排障，给用户一条可读提示。 */
function reportCompanionFailure(what: string): (error: unknown) => void {
  return error => {
    console.warn(`View companion bindings failed to load: ${what}`, error);
    flash($t('msg.editorCompanionsFailed'));
  };
}
export const ensureImagehost = (): Promise<ImagehostModule> =>
  (imagehostPromise ??= resetOnFailure(import('../markdown-view/imagehost').then(m => {
    imagehostMod = m;
    bytesToBase64 = m.bytesToBase64;
    return m;
  }), () => { imagehostPromise = null; }));
let textViewPromise: Promise<TextViewModule> | null = null;
export const loadTextView = (): Promise<TextViewModule> =>
  (textViewPromise ??= resetOnFailure(import('../text-view/view').then(m => {

    // 伴生绑定后台就位：生产环境 highlight 随主模块同图（静态依赖）已被求值，此 import 为
    // 缓存命中（微任务级）；不阻塞挂载链
    void background(import('../text-view/highlight').then(hl => { HIGHLIGHT_LANGS = hl.HIGHLIGHT_LANGS; }).catch(reportCompanionFailure('highlight')));
    return m;
  }), () => { textViewPromise = null; }));
let editPromise: Promise<EditModule> | null = null;
export const loadEdit = (): Promise<EditModule> =>
  (editPromise ??= resetOnFailure(import('../text-view/edit').then(m => {

    EDIT_LIMIT = m.EDIT_LIMIT;
    snapshotEditorBufferState = m.snapshotEditorBufferState;
    // 各伴生模块拆分为独立容错后台绑定：单个非核心模块（如 highlight / imagehost）失败绝不连坐
    // 导致 undoDepth / redoDepth 或 mdformat 永久失效，同时保持不阻塞编辑器主挂载链。
    void background(
      import('@codemirror/commands')
        .then(cmd => {
          undoDepth = cmd.undoDepth;
          redoDepth = cmd.redoDepth;
        })
        .catch(reportCompanionFailure('@codemirror/commands')),
    );
    void background(
      import('../markdown-view/mdformat')
        .then(md => {
          runMdFormat = md.runMdFormat;
          editMarkdownLink = md.editMarkdownLink;
          MD_INLINE_COMMANDS = md.MD_INLINE_COMMANDS;
          MD_BLOCK_COMMANDS = md.MD_BLOCK_COMMANDS;
        })
        .catch(reportCompanionFailure('mdformat')),
    );
    void background(
      import('../text-view/highlight')
        .then(hl => { HIGHLIGHT_LANGS = hl.HIGHLIGHT_LANGS; })
        .catch(reportCompanionFailure('highlight')),
    );
    void background(
      ensureImagehost().catch(reportCompanionFailure('imagehost')),
    );
    return m;
  }), () => { editPromise = null; }));
type MdCommandsModule = typeof import('../markdown-view/md-commands');
let mdCommandsPromise: Promise<MdCommandsModule> | null = null;
/** 排版命令清单（一张不依赖编辑器内核的小表）：直接打开到渲染面的会话里，源码编辑器可能始终没有加载过——
 *  即时渲染的右键菜单不能指望它顺手把清单带进来，按需单独取（已就位时是微任务级）。 */
export const ensureMdCommands = (): Promise<MdCommandsModule> =>
  (mdCommandsPromise ??= resetOnFailure(import('../markdown-view/md-commands').then(m => {
    MD_INLINE_COMMANDS = m.MD_INLINE_COMMANDS;
    MD_BLOCK_COMMANDS = m.MD_BLOCK_COMMANDS;
    return m;
  }), () => { mdCommandsPromise = null; }));
let imageViewPromise: Promise<ImageViewModule> | null = null;
export const loadImage = (): Promise<ImageViewModule> =>
  (imageViewPromise ??= resetOnFailure(import('../image-view/view'), () => { imageViewPromise = null; }));
let csvPromise: Promise<CsvModule> | null = null;
export const loadCsv = (): Promise<CsvModule> =>
  (csvPromise ??= resetOnFailure(import('../csv-view/table').then(m => {

    xlsxRecordProvider = m.xlsxRecordProvider;
    return m;
  }), () => { csvPromise = null; }));
let comparePromise: Promise<CompareModule> | null = null;
export const loadCompare = (): Promise<CompareModule> =>
  (comparePromise ??= resetOnFailure(import('../compare-view/view'), () => { comparePromise = null; }));
let richDocxPromise: Promise<RichDocxModule> | null = null;
export const loadRichDocx = (): Promise<RichDocxModule> =>
  (richDocxPromise ??= resetOnFailure(import('../docx-rich/view'), () => { richDocxPromise = null; }));
let pptxPromise: Promise<PptxViewModule> | null = null;
export const loadPptx = (): Promise<PptxViewModule> =>
  (pptxPromise ??= resetOnFailure(import('../pptx-view/view'), () => { pptxPromise = null; }));
let prosePromise: Promise<ProseViewModule> | null = null;
export const loadProse = (): Promise<ProseViewModule> =>
  (prosePromise ??= resetOnFailure(import('../prose-view/view'), () => { prosePromise = null; }));
let pdfPromise: Promise<PdfModule> | null = null;
/** PDF 视图懒加载：PdfView 不再被壳层静态导入，pdfjs-dist 不进首屏闭包 */
export const loadPdf = (): Promise<PdfModule> =>
  (pdfPromise ??= resetOnFailure(import('../pdf-view/view'), () => { pdfPromise = null; }));
type PanelsModule = typeof import('./panels');
let panelsPromise: Promise<PanelsModule> | null = null;
export const ensurePanels = (): Promise<PanelsModule> =>
  (panelsPromise ??= resetOnFailure(import('./panels'), () => { panelsPromise = null; }));

export const viewModules = {

  get EDIT_LIMIT() { return EDIT_LIMIT; },
  get snapshotEditorBufferState() { return snapshotEditorBufferState; },
  get HIGHLIGHT_LANGS() { return HIGHLIGHT_LANGS; },
  get undoDepth() { return undoDepth; },
  get redoDepth() { return redoDepth; },
  get runMdFormat() { return runMdFormat; },
  get editMarkdownLink() { return editMarkdownLink; },
  get MD_INLINE_COMMANDS(): MdCommandTable { return MD_INLINE_COMMANDS; },
  get MD_BLOCK_COMMANDS(): MdCommandTable { return MD_BLOCK_COMMANDS; },
  get xlsxRecordProvider() { return xlsxRecordProvider; },
  get imagehostMod() { return imagehostMod; },
  clipboardImageOf,
  mimeOfPath,
  get bytesToBase64() { return bytesToBase64; },
};
export type ViewModules = typeof viewModules;
