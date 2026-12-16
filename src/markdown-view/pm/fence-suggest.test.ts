// @vitest-environment jsdom
// 围栏代码块行内语言预选补全测试：触发、过滤、方向键、Enter/Tab/点击确认、Esc 收起、IME 与只读安全。
import { required } from '../../../tests/required';
import { afterEach, describe, expect, it } from 'vitest';
import { history, undo } from 'prosemirror-history';
import { EditorState, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { markdownInputPlugins } from './input-rules';
import { markdownSchema as schema } from './schema';

Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect(40, 80, 10, 20) as DOMRect;

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach(view => { view.destroy(); });
  document.body.replaceChildren();
});

function createEditor(text = '', editable = true): EditorView {
  const doc = schema.node('doc', null, [schema.node('paragraph', null, text ? schema.text(text) : undefined)]);
  const host = document.body.appendChild(document.createElement('div'));
  const view = new EditorView(host, {
    state: EditorState.create({
      doc,
      selection: TextSelection.create(doc, text.length + 1),
      plugins: [...markdownInputPlugins(), history()],
    }),
    editable: () => editable,
    handleScrollToSelection: () => true,
  });
  views.push(view);
  return view;
}

function type(view: EditorView, text: string): void {
  for (const char of text) {
    const { from, to } = view.state.selection;
    const insert = () => view.state.tr.insertText(char, from, to);
    if (!view.someProp('handleTextInput', run => run(view, from, to, char, insert))) view.dispatch(insert());
  }
}

function pressKey(view: EditorView, key: string, flags?: KeyboardEventInit): boolean {
  const event = new KeyboardEvent('keydown', { key, cancelable: true, bubbles: true, ...flags });
  view.dom.dispatchEvent(event);
  return event.defaultPrevented;
}

const menu = (): HTMLElement | null => document.body.querySelector<HTMLElement>('.md-fence-suggest');
const options = (): HTMLElement[] => [...document.body.querySelectorAll<HTMLElement>('.md-fence-suggest [role="option"]')];
const activeOption = (): HTMLElement | null => document.body.querySelector<HTMLElement>('.md-fence-suggest [role="option"].is-active');
const topBlock = (view: EditorView) => required(view.state.doc.firstChild);

describe('围栏代码块行内语言预选', () => {
  it('输入 ```shell 弹出候选并默认预选 bash，按 Enter 直接生成 bash 代码块且可一步撤销', () => {
    const view = createEditor();
    type(view, '```shell');
    expect(menu()).not.toBeNull();
    expect(required(menu()).hidden).toBe(false);
    expect(activeOption()?.querySelector('.md-code-lang-option-id')?.textContent).toBe('bash');

    expect(pressKey(view, 'Enter')).toBe(true);
    expect(topBlock(view).type).toBe(schema.nodes.code_block);
    expect(topBlock(view).attrs).toMatchObject({ fence: '`', fenceLength: 3, lang: 'bash' });
    expect(menu()).toBeNull();

    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(topBlock(view).type).toBe(schema.nodes.paragraph);
    expect(topBlock(view).textContent).toBe('```shell');
  });

  it('输入 ```sh 可用前缀匹配预选，按 Tab 确认补全并创建代码块', () => {
    const view = createEditor();
    type(view, '```sh');
    expect(activeOption()?.querySelector('.md-code-lang-option-id')?.textContent).toBe('bash');
    expect(pressKey(view, 'Tab')).toBe(true);
    expect(topBlock(view).type).toBe(schema.nodes.code_block);
    expect(topBlock(view).attrs.lang).toBe('bash');
  });

  it('刚输入 ``` 时展示常用语言但不强选，直接 Enter 建纯文本块；↑/↓ 可挑选候选', () => {
    const plain = createEditor();
    type(plain, '```');
    expect(options().length).toBeGreaterThan(3);
    expect(activeOption()).toBeNull();
    expect(pressKey(plain, 'Enter')).toBe(true);
    expect(topBlock(plain).type).toBe(schema.nodes.code_block);
    expect(topBlock(plain).attrs.lang).toBe('');

    const picked = createEditor();
    type(picked, '```');
    expect(pressKey(picked, 'ArrowDown')).toBe(true);
    const firstId = required(required(required(activeOption()).querySelector('.md-code-lang-option-id')).textContent);
    expect(pressKey(picked, 'ArrowDown')).toBe(true);
    const secondId = required(required(required(activeOption()).querySelector('.md-code-lang-option-id')).textContent);
    expect(secondId).not.toBe(firstId);
    expect(pressKey(picked, 'ArrowUp')).toBe(true);
    expect(required(required(activeOption()).querySelector('.md-code-lang-option-id')).textContent).toBe(firstId);
    expect(pressKey(picked, 'Enter')).toBe(true);
    expect(topBlock(picked).type).toBe(schema.nodes.code_block);
    expect(topBlock(picked).attrs.lang).toBe(firstId);
  });

  it('点击候选项直接生成对应语言代码块', () => {
    const view = createEditor();
    type(view, '```py');
    const pythonOption = options().find(el => el.querySelector('.md-code-lang-option-id')?.textContent === 'python');
    expect(pythonOption).toBeDefined();
    required(pythonOption).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    required(pythonOption).click();
    expect(topBlock(view).type).toBe(schema.nodes.code_block);
    expect(topBlock(view).attrs.lang).toBe('python');
    expect(menu()).toBeNull();
  });

  it('按 Esc 收起预选后不再拦截 Enter，继续键入新字符时重新打开', () => {
    const view = createEditor();
    type(view, '```sh');
    expect(menu()).not.toBeNull();
    expect(pressKey(view, 'Escape')).toBe(true);
    expect(menu()).toBeNull();

    // 继续输入一个字符使查询改变：重新弹出
    type(view, 'e');
    expect(menu()).not.toBeNull();
    expect(activeOption()?.querySelector('.md-code-lang-option-id')?.textContent).toBe('bash');
  });

  it('无内置匹配时展示提示，按 Enter 原样保留自定义语言名', () => {
    const view = createEditor();
    type(view, '```mydsl');
    expect(menu()).not.toBeNull();
    expect(options()).toHaveLength(0);
    expect(required(menu()).querySelector('.md-code-lang-hint')).not.toBeNull();
    expect(pressKey(view, 'Enter')).toBe(true);
    expect(topBlock(view).type).toBe(schema.nodes.code_block);
    expect(topBlock(view).attrs.lang).toBe('mydsl');
  });

  it('只读模式、失焦、IME 组合与销毁时收起并清理菜单', () => {
    const readonlyView = createEditor('', false);
    readonlyView.dispatch(readonlyView.state.tr.insertText('```ts', 1, 1));
    expect(menu()).toBeNull();

    const view = createEditor();
    type(view, '```ts');
    expect(menu()).not.toBeNull();
    // IME 组合键（keyCode 229）不拦截、不确认
    expect(pressKey(view, 'Enter', { isComposing: true })).toBe(false);
    expect(topBlock(view).type).toBe(schema.nodes.paragraph);

    view.dom.dispatchEvent(new Event('compositionstart'));
    expect(menu()).toBeNull();
    // 组合未结束前不弹出
    type(view, 'x');
    expect(menu()).toBeNull();

    view.dom.dispatchEvent(new Event('compositionend'));
    // 换新编辑器验证失焦与销毁清理（ProseMirror 在 compositionend 后会有短时组合态保护）
    const view2 = createEditor();
    type(view2, '```ts');
    expect(menu()).not.toBeNull();
    view2.dom.dispatchEvent(new FocusEvent('blur'));
    expect(menu()).toBeNull();

    type(view2, 'x');
    expect(menu()).not.toBeNull();
    view2.destroy();
    expect(menu()).toBeNull();
  });
});
