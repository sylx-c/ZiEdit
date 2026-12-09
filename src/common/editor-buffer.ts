import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { historyField } from '@codemirror/commands';
import { serializeSaveText } from './text';
import { cmRestoreAnchor, type ScrollAnchor, type ScrollSurface, type CmRestoreOptions } from './scroll-anchor';
import type { MarkdownKernel } from '../markdown-view/pm/kernel';

/** 同文件切换 Markdown 形态时搬运不可变源文档、选区与撤销栈，不经过序列化。 */
export interface EditorBuffer {
  state: EditorState;
  dirty: boolean;
  /** 旧口径像素位置：无 anchor 时的兜底（仅同形态有意义） */
  scrollTop: number;
  /** 跨形态位置锚（源码行 + 同形态快照）；有则优先 */
  anchor?: ScrollAnchor;
  /** Markdown file's detected main line ending, carried across parked/remounted views. */
  markdownNewline?: string | null;
  /** 磁盘原文含混合行尾的内存标记（随缓冲搬运，保存按主类型统一并提示）；
  * 保存按主类型统一并提示（与 EditView 的 newlineMixed 同语义，跨视图一致）。 */
  markdownMixed?: boolean;
}

export interface DiskBaseline {
  len: number;
  modifiedMs: number;
}

export type ExternalChangeStatus = 'idle' | 'reloading' | 'conflict' | 'deleted' | 'readError';

export interface ExternalChangeState {
  loadedDiskBaseline: DiskBaseline | null;
  observedDiskStat: DiskBaseline | null;
  status: ExternalChangeStatus;
  inFlight: boolean;
}

/** 当前唯一内容权威；rich 时 buffer 仅作为切回源码的历史快照，不参与编辑。 */
export type MarkdownContentState =
  | { kind: 'source'; buffer: EditorBuffer }
  | { kind: 'rich'; kernel: MarkdownKernel };

export function serializeBufferedSave(buffer: EditorBuffer): string {
  return serializeSaveText(buffer.state.sliceDoc(), buffer.markdownNewline);
}

/** 挂载后还原缓冲位置：锚点交 CM6 在测量完成后执行（不能挂载即写像素 scrollTop，
 *  块高度还是估计值，随后实测纠正导致漂移；跨形态时像素更是毫无对应关系）。 */
export function restoreBufferScroll(view: EditorView, buffer: EditorBuffer | undefined, surface: ScrollSurface, options?: CmRestoreOptions): void {
  if (!buffer) return;
  if (buffer.anchor) cmRestoreAnchor(view, buffer.anchor, surface, options);
  else view.scrollDOM.scrollTop = buffer.scrollTop;
}

export function bufferHistory(buffer?: EditorBuffer): Extension {
  return buffer ? historyField.init(() => buffer.state.field(historyField)) : [];
}

/** Keep only remount data; view extensions may close over the destroyed view. */
export function snapshotEditorBufferState(state: EditorState): EditorState {
  const history = state.field(historyField, false);
  return EditorState.create({
    doc: state.doc,
    selection: state.selection,
    extensions: [EditorState.allowMultipleSelections.of(true), history ? historyField.init(() => history) : []],
  });
}
/** 只读同时约束用户输入和程序化事务；重配置本身不触碰文档及历史。 */
export class ReadOnlyControl {
  private compartment = new Compartment();
  enabled: boolean;
  constructor(enabled = false) { this.enabled = enabled; }
  private config(): Extension {
    return [EditorState.readOnly.of(this.enabled), EditorView.editable.of(!this.enabled),
      EditorState.transactionFilter.of(tr => this.enabled && tr.docChanged ? [] : tr)];
  }
  extension(): Extension { return this.compartment.of(this.config()); }
  set(view: EditorView | undefined, enabled: boolean): void {
    this.enabled = enabled;
    view?.dispatch({ effects: this.compartment.reconfigure(this.config()) });
  }
}
