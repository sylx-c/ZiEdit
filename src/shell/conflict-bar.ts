import { t } from '../common/i18n';

export interface ConflictBarActions {
  /** 保留内存编辑与原保存基线；后续保存仍受磁盘冲突保护。 */
  keep(): void;
  /** 先确保当前编辑有可恢复快照，再重新加载磁盘版。 */
  reload(): Promise<void>;
  /** 冻结当前内存文本与最新磁盘文本并打开对比标签。 */
  compare(): void;
}

export interface ConflictBarOptions {
  /** 磁盘版可读性：重载与比较只对可读的磁盘版提供。
   *  false = 展示前已探测到不可读：只保留「保留当前编辑」，隐藏重载／对比并如实说明。 */
  diskReadable?: boolean;
}

/**
 * 编辑器顶部的非模态冲突条。它不夺取焦点、不遮挡正文：
 * 用户可以继续编辑，也可以在准备好后再选择如何处理磁盘上的新版本。
 *
 * 实例按冲突路径各建一份并随该冲突存活；只有活动标签的那一条挂在编辑器顶部
 * （`attach`），其余离屏保留（`detach`），用户切回来时原样复用——
 * 同一路径的轮询重复通知不会替换正要被点击的按钮。
 */
export class ConflictBar {
  readonly el: HTMLElement;
  private readonly path: string;

  constructor(path: string, actions: ConflictBarActions, options: ConflictBarOptions = {}) {
    this.path = path;
    this.el = document.createElement('div');
    this.el.className = 'conflict-bar';
    this.el.setAttribute('role', 'status');
    this.el.dataset.conflictPath = path;

    const text = document.createElement('span');
    text.className = 'conflict-text';
    text.textContent = t('conflict.title');
    const buttons = document.createElement('span');
    buttons.className = 'conflict-actions';
    buttons.append(this.button('conflict.keep', 'conflict-keep', () => actions.keep()));
    if (options.diskReadable !== false) {
      // 磁盘版不可读时不提供「重载」「对比」（不对不可读／不存在的版本重载或比较）：
      // 点击后才失败的按钮是误导，按「保留当前编辑 + 另存」收窄，并给一句如实说明。
      buttons.append(
        this.button('conflict.reload', 'conflict-reload', () => { void actions.reload(); }),
        this.button('conflict.compare', 'conflict-compare', () => actions.compare()),
      );
    }
    this.el.append(text, buttons);
    if (options.diskReadable === false) {
      const note = document.createElement('span');
      note.className = 'conflict-note';
      note.textContent = t('conflict.diskUnreadable');
      this.el.append(note);
    }
  }

  /** 同一路径重复通知时不重建，避免用户正要点击时按钮被替换。 */
  matches(path: string): boolean { return this.path === path; }

  /** 挂到宿主末尾（已挂载则不动，保持按钮与焦点原样）。 */
  attach(host: HTMLElement): void {
    if (this.el.parentNode !== host) host.append(this.el);
  }

  /** 离屏保留：不销毁，切回所属标签时再挂。 */
  detach(): void { this.el.remove(); }

  destroy(): void { this.el.remove(); }

  private button(label: string, cls: string, run: () => void): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `conflict-btn ${cls}`;
    button.textContent = t(label);
    button.addEventListener('click', run);
    return button;
  }
}
