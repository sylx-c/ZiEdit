// 类型-only 模块：EditorState 仅出现在类型位（缓冲的不可变状态句柄），运行期依赖已拆至 cm-editor-buffer.ts
import type { EditorState } from '@codemirror/state';
import { serializeSaveText } from './text';
import type { ScrollAnchor } from './scroll-anchor';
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
  version?: import('./ipc').FileVersion;
  relocated?: boolean;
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

export function serializeBufferedSave(buffer: EditorBuffer | { text: string; markdownNewline?: string | null }): string {
  return serializeSaveText('text' in buffer ? buffer.text : buffer.state.sliceDoc(), buffer.markdownNewline);
}

