/**
 * 视图模块懒加载（性能 Pass 1）：TextView / EditView / ImageView / CsvView / CompareView / RichDocxView
 * 与 mdformat / imagehost / panels / @codemirror/commands 等重依赖离开首屏 chunk——首次挂载时动态 import
 * 并缓存模块 Promise（并发挂载共享同一加载）。
 * 占位绑定：加载前用语义安全的占位（instanceof 恒 false、常量取安全缺省、纯函数零副作用），模块就位即覆写为真实实现
 * （挂载分支在构造视图前 await，保证此后 instanceof / 调用全部生效）。
 * app.ts 与各壳层模块统一经 viewModules 读写同一份绑定（getter/setter），不另存副本。
 * 依赖方向：app → view-modules → 各 *-view 模块（仅动态 import）；本模块不得静态 import 任何重依赖
 * （唯一静态依赖是 shell/chrome 的 flash：伴生绑定加载失败时要给用户提示）。
 * Markdown 渲染预览 / 即时渲染的 PM 内核不在这里：它由 view-router 在挂载分支里直接动态 import（../markdown-view/pm/view）。
 */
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
let TextView: TextViewModule['TextView'] = class {} as unknown as TextViewModule['TextView'];
let ImageView: ImageViewModule['ImageView'] = class {} as unknown as ImageViewModule['ImageView'];
let EditView: EditModule['EditView'] = class {} as unknown as EditModule['EditView'];
let CsvView: CsvModule['CsvView'] = class {} as unknown as CsvModule['CsvView'];
let CompareView: CompareModule['CompareView'] = class {} as unknown as CompareModule['CompareView'];
let RichDocxView: RichDocxModule['RichDocxView'] = class {} as unknown as RichDocxModule['RichDocxView'];
let PptxView: PptxViewModule['PptxView'] = class {} as unknown as PptxViewModule['PptxView'];
let ProseView: ProseViewModule['ProseView'] = class {} as unknown as ProseViewModule['ProseView'];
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
let clipboardImageOf: ImagehostModule['clipboardImageOf'] = () => null;
let mimeOfPath: ImagehostModule['mimeOfPath'] = () => null;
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
    clipboardImageOf = m.clipboardImageOf;
    mimeOfPath = m.mimeOfPath;
    bytesToBase64 = m.bytesToBase64;
    return m;
  }), () => { imagehostPromise = null; }));
let textViewPromise: Promise<TextViewModule> | null = null;
export const loadTextView = (): Promise<TextViewModule> =>
  (textViewPromise ??= resetOnFailure(import('../text-view/view').then(m => {
    TextView = m.TextView;
    // 伴生绑定后台就位：生产环境 highlight 随主模块同图（静态依赖）已被求值，此 import 为
    // 缓存命中（微任务级）；不阻塞挂载链
    void background(import('../text-view/highlight').then(hl => { HIGHLIGHT_LANGS = hl.HIGHLIGHT_LANGS; }).catch(reportCompanionFailure('highlight')));
    return m;
  }), () => { textViewPromise = null; }));
let editPromise: Promise<EditModule> | null = null;
export const loadEdit = (): Promise<EditModule> =>
  (editPromise ??= resetOnFailure(import('../text-view/edit').then(m => {
    EditView = m.EditView;
    EDIT_LIMIT = m.EDIT_LIMIT;
    snapshotEditorBufferState = m.snapshotEditorBufferState;
    // 伴生模块（highlight/mdformat/commands/imagehost）均为 edit 的静态依赖——
    // 主模块就位时其模块体已求值，下列 import 只取缓存引用（微任务级），后台补绑定即可：
    // 菜单/撤销深度/滚动定位/粘贴入稿都发生在挂载完成之后，不存在同挂载链的同步依赖
    // 登记为后台加载：测试环境收尾前会等在途加载落定（否则用例先结束时，迟到的 import 撞上环境拆除
    // 会被当成伴生加载失败记下来）；产品逻辑不变，照旧不等待
    void background(Promise.all([
      import('../text-view/highlight'),
      import('../markdown-view/mdformat'),
      import('@codemirror/commands'),
      ensureImagehost(), // 粘贴/拖放图片入稿（md 源码态）依赖
    ]).then(([hl, md, cmd]) => {
      HIGHLIGHT_LANGS = hl.HIGHLIGHT_LANGS;
      runMdFormat = md.runMdFormat;
      editMarkdownLink = md.editMarkdownLink;
      MD_INLINE_COMMANDS = md.MD_INLINE_COMMANDS;
      MD_BLOCK_COMMANDS = md.MD_BLOCK_COMMANDS;
      undoDepth = cmd.undoDepth;
      redoDepth = cmd.redoDepth;
    }).catch(reportCompanionFailure('highlight / mdformat / @codemirror/commands / imagehost')));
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
  (imageViewPromise ??= resetOnFailure(import('../image-view/view').then(m => {
    ImageView = m.ImageView;
    return m;
  }), () => { imageViewPromise = null; }));
let csvPromise: Promise<CsvModule> | null = null;
export const loadCsv = (): Promise<CsvModule> =>
  (csvPromise ??= resetOnFailure(import('../csv-view/table').then(m => {
    CsvView = m.CsvView;
    xlsxRecordProvider = m.xlsxRecordProvider;
    return m;
  }), () => { csvPromise = null; }));
let comparePromise: Promise<CompareModule> | null = null;
export const loadCompare = (): Promise<CompareModule> =>
  (comparePromise ??= resetOnFailure(import('../compare-view/view').then(m => {
    CompareView = m.CompareView;
    return m;
  }), () => { comparePromise = null; }));
let richDocxPromise: Promise<RichDocxModule> | null = null;
export const loadRichDocx = (): Promise<RichDocxModule> =>
  (richDocxPromise ??= resetOnFailure(import('../docx-rich/view').then(m => {
    // 与其它加载器一致：回填绑定。漏掉时 vm.RichDocxView 永远是占位类，instanceof 恒 false——
    // destroyView 不走它的 destroy()，视图种类被判成 'none'。
    RichDocxView = m.RichDocxView;
    return m;
  }), () => { richDocxPromise = null; }));
let pptxPromise: Promise<PptxViewModule> | null = null;
export const loadPptx = (): Promise<PptxViewModule> =>
  (pptxPromise ??= resetOnFailure(import('../pptx-view/view').then(m => {
    PptxView = m.PptxView;
    return m;
  }), () => { pptxPromise = null; }));
let prosePromise: Promise<ProseViewModule> | null = null;
export const loadProse = (): Promise<ProseViewModule> =>
  (prosePromise ??= resetOnFailure(import('../prose-view/view').then(m => {
    ProseView = m.ProseView;
    return m;
  }), () => { prosePromise = null; }));
let pdfPromise: Promise<PdfModule> | null = null;
/** PDF 视图懒加载：PdfView 不再被壳层静态导入，pdfjs-dist 不进首屏闭包 */
export const loadPdf = (): Promise<PdfModule> =>
  (pdfPromise ??= resetOnFailure(import('../pdf-view/view'), () => { pdfPromise = null; }));
type PanelsModule = typeof import('./panels');
let panelsPromise: Promise<PanelsModule> | null = null;
export const ensurePanels = (): Promise<PanelsModule> =>
  (panelsPromise ??= resetOnFailure(import('./panels'), () => { panelsPromise = null; }));
/** 可覆写的占位绑定（app.ts 与壳层各模块经此读写） */
export const viewModules = {
  get TextView() { return TextView; },
  set TextView(value: TextViewModule['TextView']) { TextView = value; },
  get ImageView() { return ImageView; },
  set ImageView(value: ImageViewModule['ImageView']) { ImageView = value; },
  get EditView() { return EditView; },
  set EditView(value: EditModule['EditView']) { EditView = value; },
  get CsvView() { return CsvView; },
  set CsvView(value: CsvModule['CsvView']) { CsvView = value; },
  get CompareView() { return CompareView; },
  set CompareView(value: CompareModule['CompareView']) { CompareView = value; },
  get RichDocxView() { return RichDocxView; },
  set RichDocxView(value: RichDocxModule['RichDocxView']) { RichDocxView = value; },
  get PptxView() { return PptxView; },
  set PptxView(value: PptxViewModule['PptxView']) { PptxView = value; },
  get ProseView() { return ProseView; },
  set ProseView(value: ProseViewModule['ProseView']) { ProseView = value; },
  get EDIT_LIMIT() { return EDIT_LIMIT; },
  set EDIT_LIMIT(value: number) { EDIT_LIMIT = value; },
  get snapshotEditorBufferState() { return snapshotEditorBufferState; },
  get HIGHLIGHT_LANGS() { return HIGHLIGHT_LANGS; },
  set HIGHLIGHT_LANGS(value: readonly string[]) { HIGHLIGHT_LANGS = value; },
  get undoDepth() { return undoDepth; },
  set undoDepth(value: CommandsModule['undoDepth']) { undoDepth = value; },
  get redoDepth() { return redoDepth; },
  set redoDepth(value: CommandsModule['redoDepth']) { redoDepth = value; },
  get runMdFormat() { return runMdFormat; },
  set runMdFormat(value: MdFormatModule['runMdFormat']) { runMdFormat = value; },
  get editMarkdownLink() { return editMarkdownLink; },
  set editMarkdownLink(value: MdFormatModule['editMarkdownLink']) { editMarkdownLink = value; },
  get MD_INLINE_COMMANDS(): MdCommandTable { return MD_INLINE_COMMANDS; },
  set MD_INLINE_COMMANDS(value: MdCommandTable) { MD_INLINE_COMMANDS = value; },
  get MD_BLOCK_COMMANDS(): MdCommandTable { return MD_BLOCK_COMMANDS; },
  set MD_BLOCK_COMMANDS(value: MdCommandTable) { MD_BLOCK_COMMANDS = value; },
  get xlsxRecordProvider() { return xlsxRecordProvider; },
  set xlsxRecordProvider(value: CsvModule['xlsxRecordProvider']) { xlsxRecordProvider = value; },
  get imagehostMod() { return imagehostMod; },
  set imagehostMod(value: ImagehostModule | null) { imagehostMod = value; },
  get clipboardImageOf() { return clipboardImageOf; },
  set clipboardImageOf(value: ImagehostModule['clipboardImageOf']) { clipboardImageOf = value; },
  get mimeOfPath() { return mimeOfPath; },
  set mimeOfPath(value: ImagehostModule['mimeOfPath']) { mimeOfPath = value; },
  get bytesToBase64() { return bytesToBase64; },
  set bytesToBase64(value: ImagehostModule['bytesToBase64']) { bytesToBase64 = value; },
};
export type ViewModules = typeof viewModules;
