// @vitest-environment jsdom
// 行批处理回归锁：行批处理在以换行结尾的文档上，不得把 CM 文末断行产生的幻影空行
// 当作可排序内容（排序后被移到首行），替换范围也不得吞掉文末换行。
// 用例：pear\napple\nmango\n 排序后必须恰为 apple\nmango\npear\n。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditView } from '../src/text-view/edit';

const views: EditView[] = [];
afterEach(() => {
  while (views.length) views.pop()!.destroy(); // 每视图恰销毁一次
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

/** 构造真 EditView（草稿路径，无 IPC 依赖）；等待 CM 挂载完成。 */
async function makeView(doc: string): Promise<EditView> {
  const { promise: gate, resolve: ready } = Promise.withResolvers<void>();
  const view = new EditView(document.body.appendChild(document.createElement('div')), {
    path: null,
    language: null,
    encoding: 'UTF-8',
    initialDoc: doc,
    onStatus: () => {},
    onSaveAsNeeded: () => {},
    onSaved: () => {},
    onReady: () => ready(),
    onConfirm: () => Promise.resolve(true),
    onAlert: () => {},
  });
  views.push(view);
  await gate;
  return view;
}

const doc = (view: EditView): string => view.view.state.doc.toString();

describe('行批处理：文末断行：文末断行的幻影空行不参与排序、文末换行不被吞掉', () => {
  it('排序 pear\\napple\\nmango\\n 得到 apple\\nmango\\npear\\n（无首行空行、保留尾换行）', async () => {
    const view = await makeView('pear\napple\nmango\n');
    view.lineBatch('sort');
    expect(doc(view)).toBe('apple\nmango\npear\n');
  });

  it('无尾换行文档排序行为不变（回归对照）', async () => {
    const view = await makeView('pear\napple\nmango');
    view.lineBatch('sort');
    expect(doc(view)).toBe('apple\nmango\npear');
  });

  it('去重同样不吞尾换行、不引入幻影行', async () => {
    const view = await makeView('a\na\nb\n');
    view.lineBatch('dedupe');
    expect(doc(view)).toBe('a\nb\n');
  });

  it('中间空行仍按内容参与删空行（只有幻影行被豁免）', async () => {
    const view = await makeView('a\n\nb\n');
    view.lineBatch('removeEmpty');
    expect(doc(view)).toBe('a\nb\n');
  });
});
