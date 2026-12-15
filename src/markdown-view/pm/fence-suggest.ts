// pm/fence-suggest.ts —— 即时渲染下输入围栏代码块（``` / ~~~）时的行内语言预选补全。
// 复用 code-language-catalog 的离线目录与 .md-code-lang-menu 的既有视觉样式：
// 用户在段落中输入 ``` 或 ```sh / ```shell 等围栏前缀时，在光标附近弹出候选列表，
// 支持 ↑/↓ 切换、Enter / Tab / 点击确认并直接生成对应语言的 code_block，Esc 临时收起。
import { closeHistory } from 'prosemirror-history';
import { Plugin, PluginKey, TextSelection, type EditorState } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { isCompositionKey } from '../../common/composition-key';
import { t } from '../../common/i18n';
import { filterCodeLanguages, type CodeLanguageEntry } from './nodeviews/code-language-catalog';
import { markdownSchema as schema } from './schema';

const { nodes, marks } = schema;

const FENCE_RE = /^(`{3,}|~{3,})[ \t]*([^`~\s]*)[ \t]*$/;
const SUGGEST_LIMIT = 10;
const MENU_GAP_PX = 4;
const MENU_MIN_PX = 96;
const MENU_MAX_PX = 240;
const EDGE_MARGIN_PX = 8;

let suggestMenuSeq = 0;

export interface FenceMatch {
  pos: number;
  caretPos: number;
  fence: string;
  fenceLength: number;
  query: string;
  text: string;
}

function inTable($pos: EditorState['selection']['$from']): boolean {
  for (let depth = $pos.depth; depth > 0; depth--) {
    if ($pos.node(depth).type === nodes.table) return true;
  }
  return false;
}

function insideCodeMark(state: EditorState, start: number, end: number): boolean {
  return state.doc.rangeHasMark(start, end, marks.code)
    || Boolean(state.storedMarks?.some(mark => mark.type === marks.code));
}

/** 光标位于普通段落末尾且整行匹配围栏代码块开头时返回匹配信息；否则返回 null。 */
export function matchFenceAtSelection(state: EditorState): FenceMatch | null {
  const { selection } = state;
  if (!(selection instanceof TextSelection) || !selection.empty) return null;
  const { $from } = selection;
  if ($from.parent.type !== nodes.paragraph || $from.parentOffset !== $from.parent.content.size) return null;
  if (inTable($from) || insideCodeMark(state, $from.start(), $from.end())) return null;
  const text = $from.parent.textBetween(0, $from.parentOffset, '', '\ufffc');
  if (text.includes('\ufffc')) return null;
  const match = FENCE_RE.exec(text);
  if (!match) return null;
  return {
    pos: $from.before(),
    caretPos: $from.pos,
    fence: match[1][0],
    fenceLength: match[1].length,
    query: match[2],
    text,
  };
}

interface FenceSuggestController {
  handleKeyDown(view: EditorView, event: KeyboardEvent): boolean;
  update(view: EditorView): void;
  destroy(): void;
}

function createFenceSuggestController(view: EditorView): FenceSuggestController {
  const doc = view.dom.ownerDocument;
  const menu = doc.createElement('div');
  menu.className = 'md-code-lang-menu md-fence-suggest';
  menu.id = `md-fence-suggest-${++suggestMenuSeq}`;
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', t('md.code.languageOptions'));
  menu.hidden = true;

  const baseListeners = new AbortController();
  let openListeners: AbortController | null = null;
  let open = false;
  let currentMatch: FenceMatch | null = null;
  let options: readonly CodeLanguageEntry[] = [];
  let activeIndex = -1;
  let lastQuery: string | null = null;
  let dismissedKey: string | null = null;

  const matchKey = (match: FenceMatch): string => `${match.pos}:${match.text}`;

  const detachOpenListeners = (): void => {
    openListeners?.abort();
    openListeners = null;
  };

  const close = (): void => {
    if (!open) return;
    open = false;
    currentMatch = null;
    options = [];
    activeIndex = -1;
    lastQuery = null;
    menu.hidden = true;
    menu.classList.remove('is-above');
    menu.style.maxHeight = '';
    menu.remove();
    detachOpenListeners();
  };

  const renderActive = (): void => {
    const items = menu.querySelectorAll<HTMLElement>('[role="option"]');
    items.forEach((element, index) => {
      const active = index === activeIndex;
      element.classList.toggle('is-active', active);
      element.setAttribute('aria-selected', String(active));
      if (active) element.scrollIntoView?.({ block: 'nearest' });
    });
  };

  const place = (): void => {
    if (!open || !currentMatch || view.isDestroyed) return;
    const frame = doc.defaultView;
    if (!frame) return;
    let caret: { left: number; right: number; top: number; bottom: number };
    try {
      caret = view.coordsAtPos(currentMatch.caretPos);
    } catch {
      return;
    }
    const clip = view.dom.closest<HTMLElement>('.md-pm-scroll')?.getBoundingClientRect();
    const topBound = clip && clip.height > 0 ? Math.max(0, clip.top) : 0;
    const bottomBound = clip && clip.height > 0 ? Math.min(frame.innerHeight, clip.bottom) : frame.innerHeight;
    const desired = Math.max(menu.scrollHeight, menu.getBoundingClientRect().height, MENU_MIN_PX);
    const spaceBelow = bottomBound - caret.bottom - MENU_GAP_PX;
    const spaceAbove = caret.top - MENU_GAP_PX - topBound;
    const openAbove = spaceBelow < desired && spaceAbove > spaceBelow;
    const available = openAbove ? spaceAbove : spaceBelow;
    const maxHeight = Math.min(MENU_MAX_PX, Math.max(MENU_MIN_PX, Math.floor(available)));

    menu.classList.toggle('is-above', openAbove);
    menu.style.maxHeight = `${maxHeight}px`;
    if (openAbove) {
      menu.style.top = 'auto';
      menu.style.bottom = `${Math.max(EDGE_MARGIN_PX, Math.round(frame.innerHeight - caret.top + MENU_GAP_PX))}px`;
    } else {
      menu.style.bottom = 'auto';
      menu.style.top = `${Math.max(EDGE_MARGIN_PX, Math.round(caret.bottom + MENU_GAP_PX))}px`;
    }

    const menuWidth = menu.getBoundingClientRect().width || 180;
    const maxLeft = Math.max(EDGE_MARGIN_PX, frame.innerWidth - menuWidth - EDGE_MARGIN_PX);
    const left = Math.min(maxLeft, Math.max(EDGE_MARGIN_PX, Math.round(caret.left)));
    menu.style.left = `${left}px`;
  };

  const attachOpenListeners = (): void => {
    if (openListeners) return;
    const controller = new AbortController();
    openListeners = controller;
    doc.addEventListener('scroll', place, { capture: true, passive: true, signal: controller.signal });
    doc.defaultView?.addEventListener('resize', place, { signal: controller.signal });
  };

  const accept = (entry: CodeLanguageEntry): boolean => {
    if (!currentMatch || view.isDestroyed || !view.editable) return false;
    const { pos, fence, fenceLength } = currentMatch;
    const block = view.state.doc.nodeAt(pos);
    if (!block || block.type !== nodes.paragraph) return false;
    let tr: ReturnType<EditorView['state']['tr']['replaceWith']>;
    if (entry.id === 'mermaid') {
      const atom = nodes.mermaid_block.create({ source: '' });
      tr = view.state.tr.replaceWith(pos, pos + block.nodeSize, [atom, nodes.paragraph.create()]);
      tr.setSelection(TextSelection.create(tr.doc, pos + atom.nodeSize + 1));
    } else {
      const codeBlock = nodes.code_block.create({ fence, fenceLength, lang: entry.id });
      tr = view.state.tr.replaceWith(pos, pos + block.nodeSize, codeBlock);
      tr.setSelection(TextSelection.create(tr.doc, pos + 1));
    }
    dismissedKey = null;
    close();
    view.dispatch(closeHistory(tr).scrollIntoView());
    view.focus();
    return true;
  };

  const renderMenu = (match: FenceMatch): void => {
    const queryChanged = !open || lastQuery !== match.query;
    currentMatch = match;
    if (queryChanged) {
      options = filterCodeLanguages(match.query, SUGGEST_LIMIT);
      // 有输入关键字时默认预选首位匹配项；刚敲 ``` / ~~~ 时不强制预选，直接回车仍创建纯文本代码块
      activeIndex = match.query && options.length ? 0 : -1;
      lastQuery = match.query;

      menu.replaceChildren();
      options.forEach((entry, index) => {
        const option = doc.createElement('div');
        option.className = 'md-code-lang-option';
        option.id = `${menu.id}-${index}`;
        option.dataset.index = String(index);
        option.setAttribute('role', 'option');
        const label = doc.createElement('span');
        label.className = 'md-code-lang-option-label';
        label.textContent = entry.label;
        const id = doc.createElement('span');
        id.className = 'md-code-lang-option-id';
        id.textContent = entry.id;
        option.append(label, id);
        menu.append(option);
      });
      if (!options.length) {
        const hint = doc.createElement('div');
        hint.className = 'md-code-lang-hint';
        hint.setAttribute('role', 'status');
        hint.textContent = t('md.code.languageNoMatch');
        menu.append(hint);
      }
      renderActive();
    }

    if (!open) {
      open = true;
      menu.hidden = false;
      if (!menu.isConnected) doc.body.append(menu);
      attachOpenListeners();
    }
    place();
  };

  const sync = (currentView: EditorView): void => {
    if (currentView.isDestroyed || !currentView.editable || currentView.composing) {
      close();
      return;
    }
    const match = matchFenceAtSelection(currentView.state);
    if (!match) {
      dismissedKey = null;
      close();
      return;
    }
    const key = matchKey(match);
    if (dismissedKey === key) {
      close();
      return;
    }
    dismissedKey = null;
    renderMenu(match);
  };

  // 点击候选时不夺走编辑器焦点，抬起时确认并生成代码块
  menu.addEventListener('mousedown', event => event.preventDefault(), { signal: baseListeners.signal });
  menu.addEventListener('click', event => {
    const option = (event.target as Element | null)?.closest<HTMLElement>('[role="option"]');
    const entry = option && options[Number(option.dataset.index)];
    if (entry) accept(entry);
  }, { signal: baseListeners.signal });

  view.dom.addEventListener('blur', () => close(), { signal: baseListeners.signal });
  view.dom.addEventListener('compositionstart', () => close(), { signal: baseListeners.signal });

  return {
    handleKeyDown(currentView, event) {
      if (!open || !currentView.editable || currentView.composing || isCompositionKey(event)) return false;
      if (event.ctrlKey || event.metaKey || event.altKey) return false;

      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (!options.length) return false;
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        activeIndex = activeIndex < 0
          ? (delta > 0 ? 0 : options.length - 1)
          : (activeIndex + delta + options.length) % options.length;
        renderActive();
        return true;
      }

      if (event.key === 'Escape') {
        if (currentMatch) dismissedKey = matchKey(currentMatch);
        close();
        return true;
      }

      if (event.key === 'Tab') {
        if (!options.length) return false;
        const entry = options[activeIndex >= 0 ? activeIndex : 0];
        return entry ? accept(entry) : false;
      }

      if (event.key === 'Enter') {
        const entry = activeIndex >= 0 ? options[activeIndex] : undefined;
        return entry ? accept(entry) : false;
      }

      return false;
    },
    update: sync,
    destroy() {
      baseListeners.abort();
      close();
    },
  };
}

const fenceSuggestKey = new PluginKey<void>('markdownFenceSuggest');

/** 围栏代码块行内语言预选插件：需注册在通用键盘插件之前，以便菜单打开时优先仲裁方向键 / Enter / Tab / Esc。 */
export function fenceSuggestPlugin(): Plugin {
  const controllers = new WeakMap<EditorView, FenceSuggestController>();
  return new Plugin({
    key: fenceSuggestKey,
    props: {
      handleKeyDown(view, event) {
        return controllers.get(view)?.handleKeyDown(view, event) ?? false;
      },
    },
    view(editorView) {
      const controller = createFenceSuggestController(editorView);
      controllers.set(editorView, controller);
      return {
        update(current) { controller.update(current); },
        destroy() {
          controllers.delete(editorView);
          controller.destroy();
        },
      };
    },
  });
}
