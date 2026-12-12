// 依赖 @codemirror/* 的缓冲搬运与只读控制：从 editor-buffer.ts 拆出，使 editor-buffer.ts
// 不携带任何 CodeMirror 运行时依赖（可被首屏静态闭包安全引用）。运行期经 text-view/edit.ts
// 的静态依赖随懒编辑模块加载，壳层经 loadEdit() 的伴生绑定取用，不得静态 import 本文件。

import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { historyField } from '@codemirror/commands';
import { cmRestoreAnchor, type ScrollSurface, type CmRestoreOptions } from './scroll-anchor';
import type { EditorBuffer } from './editor-buffer';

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
