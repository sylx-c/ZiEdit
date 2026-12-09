// 文件树 —— 懒加载目录树（目录优先排序，点击文件回调打开）
// 目录跟随——reveal 逐级展开定位；无本地根时空态
// 行结构：.tr / .tr-group / .tr-children 参考线，kind 色图标
import { listDir, fileStat, contentBinary, type DirEntry } from '../common/ipc';
import { errorText, t, tf } from '../common/i18n';

export interface TreeActions {
  onOpenFile: (path: string) => void;
  /** 过滤框粘贴路径：允许沿既有打开通道打开目录。 */
  onOpenPath?: (path: string, isDir: boolean) => void;
  /** 文件行右键；sel 为 Ctrl+多选集合（≥2 时右键可直达比较） */
  onContextFile?: (path: string, x: number, y: number, sel?: string[]) => void;
  onContextBlank?: (x: number, y: number) => void;
  /** 目录行右键（新建/重命名等轻量管理） */
  onContextDir?: (path: string, x: number, y: number) => void;
  onCreateHere?: (path: string, isDir: boolean) => void;
  /** 需要明确反馈的场景（路径框输入无效路径回车等）：宿主接通知条 */
  onNotify?: (message: string) => void;
  /** 宿主提供的「打开文件夹」入口（保留接线；无目录时不再渲染按钮） */
  onOpenFolder?: () => void;
  /** 空态「显示全部文件」：宿主同步 fileTreeShowAll 设置并持久化 */
  onShowAllChange?: (showAll: boolean) => void;
  /** 展开态变化（根 + 已展开目录，展开序）：宿主据此同步目录监听集合 */
  onExpansionChange?: (dirs: string[]) => void;
}

export interface TreeRoot {
  label: string;
  path: string; // 本地路径
}

/** 文件树可见空态原因（无目录 / 空目录 / 全被二进制规则隐藏 / 过滤零命中 / 访问受限） */
export type FileTreeEmptyReason = 'no-root' | 'empty-dir' | 'all-binary' | 'filter-no-match' | 'access-denied';

/** 扩展名 → 文件类型色（data-kind 驱动 --kc） */
const KIND_BY_EXT: Record<string, string> = {
  rs: 'rs', ts: 'ts', tsx: 'ts', js: 'ts', mjs: 'ts', json: 'json', jsonc: 'json',
  md: 'md', markdown: 'md', bin: 'bin', dat: 'bin', exe: 'bin', dll: 'bin', so: 'bin',
  toml: 'toml', ini: 'toml', cfg: 'toml', yaml: 'toml', yml: 'toml',
};

export function kindOf(name: string): string | null {
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
  return KIND_BY_EXT[ext] ?? null;
}

/**
 * filePath 相对 rootPath 的路径段（目录跟随用）；不在根下返回 null。
 * Windows 路径统一反斜杠并不区分大小写比较；POSIX 保留原样。纯函数，便于单测。
 */
/** Windows 路径：盘符开头或 UNC（\\server\share）——统一反斜杠并不区分大小写。 */
const isWinPath = (path: string): boolean => /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\');

export function relativeToRoot(rootPath: string, filePath: string): string[] | null {
  const norm = (p: string): string => {
    let s = p.trim();
    if (isWinPath(s)) s = s.replace(/\//g, '\\');
    if (s.length > 3) s = s.replace(/[\\/]+$/, '');
    return s;
  };
  const root = norm(rootPath);
  const file = norm(filePath);
  if (!root || !file) return null;
  const win = isWinPath(root);
  const sep = win ? '\\' : '/';
  const low = (s: string): string => (win ? s.toLowerCase() : s);
  const prefix = root.endsWith(sep) ? root : root + sep;
  if (low(file) === low(root)) return [];
  if (!low(file).startsWith(low(prefix))) return null;
  return file.slice(prefix.length).split(/[\\/]+/).filter(Boolean);
}

const SVG_ARROW = '<svg class="ic s12" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.6l4.4 4.4L6 12.4"/></svg>';
const SVG_DIR = '<svg class="ic s14" viewBox="0 0 16 16" aria-hidden="true"><path d="M1.9 3.9h4.7l1.5 1.9h6v8.3H1.9z"/><path class="sec" d="M1.9 7.1h12.2"/></svg>';
const SVG_FILE = '<svg class="ic s14" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.2 1.9h5l3.2 3.1v9.1H4.2z"/><path class="fold" d="M9.2 1.9v3.1h3.2z"/></svg>';
const SVG_DIR_PLUS = '<svg class="ic s14" viewBox="0 0 16 16" aria-hidden="true"><path d="M1.9 3.9h4.7l1.5 1.9h6v8.3H1.9z"/><path d="M8 7.8v4.4M5.8 10h4.4"/></svg>';

export class FileTree {
  private expanded = new Set<string>();
  /** 目录读取缓存：共享同一 Promise，并发调用者共同等待而非提前返回空容器 */
  private cache = new Map<string, Promise<DirEntry[]>>();
  /** 已读到的目录条目（含被二进制规则隐藏的原始条目，空态判定用） */
  private entries = new Map<string, DirEntry[]>();
  private errorDirs = new Map<string, unknown>();
  private filter = '';
  private preFilterCollapsed: Set<string> | null = null;
  private filterInput!: HTMLInputElement;
  private listHost!: HTMLDivElement;
  private allRows: Array<{ el: HTMLElement; name: string; isDir: boolean; key: string }> = [];
  /** 行索引：key → 行记录，applyFilter/setActive/reveal 复用免线性扫描 */
  private rowByKey = new Map<string, { el: HTMLElement; name: string; isDir: boolean; key: string }>();
  /** 组索引：目录 key → { group, row }；groupOrder 为创建序（父组必先于子组，逆序即自底向上） */
  private groupEls = new Map<string, { group: HTMLElement; row: HTMLElement }>();
  private groupOrder: string[] = [];
  /** 组 key → 直接子行 key（文件行 + 目录行；与物化 DOM 子节点一一对应） */
  private childRows = new Map<string, string[]>();
  /** 过滤防抖定时器（150ms，leading+trailing；清空即时恢复） */
  private filterTimer: ReturnType<typeof setTimeout> | null = null;
  /** Ctrl+多选集合（两个文件右键直达比较） */
  private multiSel = new Set<string>();
  private roots: TreeRoot[] = [];
  /** 供共享路径动作判定相对路径边界；只读快照，不暴露可变内部数组。 */
  get rootPaths(): readonly string[] { return this.roots.map(root => root.path); }
  /** 渲染代际：render/refresh 递增；expandInto 的迟到续体（并发重建竞态）按代际弃置 */
  private renderGen = 0;
  /** 定向刷新队列：同一棵树上的重建串行执行，避免并发删建同一目录的持有者 */
  private refreshQueue: Promise<void> = Promise.resolve();
  /** 目录重建世代：key → 该目录最近一次定向刷新的序号；旧读取续体据此放弃重建持有者 */
  private dirGen = new Map<string, number>();
  /** 新根默认是否展开：自动目录跟随=false（只显示根行）；显式打开文件夹/返回上级=true */
  private defaultExpandRoots: boolean;
  /** 上次渲染的根路径：同根刷新保留手动展开状态，换根才应用默认展开策略 */
  private renderedRootPaths: string[] = [];
  /** 当前活动文件（定向刷新后恢复高亮，不重新触发定位） */
  private activePath: string | null = null;
  private pendingReveal: string | null = null;

  constructor(
    private container: HTMLElement,
    rootPath: string | TreeRoot[],
    private actions: TreeActions,
    options: { expandRoots?: boolean; showAllFiles?: boolean } = {}
  ) {
    this.roots = Array.isArray(rootPath) ? rootPath : [{ label: 'Home', path: rootPath }];
    this.defaultExpandRoots = options.expandRoots ?? true;
    this.showAllFiles = options.showAllFiles === true;
  }

  /** 已知二进制扩展名（read_dir 免嗅探标记）默认不出树：此类文件打开也只是文本面乱码。
   *  设置 fileTreeShowAll 开启后全量展示（用户需求）。 */
  private showAllFiles = false;
  async setShowAllFiles(showAll: boolean): Promise<void> {
    if (this.showAllFiles === showAll) return;
    this.showAllFiles = showAll;
    await this.refresh(); // 清缓存重渲染（同根保留手动展开态，见 render 的 rootsChanged 判定）
  }

  async render(): Promise<void> {
    this.renderGen++;
    this.container.innerHTML = '';
    // 索引随树重建失效（过滤索引与 DOM 同生命周期）
    if (this.filterTimer) { clearTimeout(this.filterTimer); this.filterTimer = null; }
    this.allRows = [];
    this.rowByKey.clear();
    this.groupEls.clear();
    this.groupOrder = [];
    this.childRows.clear();
    const filterWrap = document.createElement('div');
    filterWrap.className = 'tree-filter';
    this.filterInput = document.createElement('input');
    this.filterInput.placeholder = `${t('sidebar.filter')} / ${t('sidebar.filterPath')} ↵`;
    this.filterInput.title = `${t('sidebar.filter')} · ${t('sidebar.filterPathTitle')}`;
    this.filterInput.addEventListener('keydown', e => {
      if (e.key !== 'Enter' || e.isComposing) return;
      const path = this.filterInput.value.trim().replace(/^"(.*)"$/, '$1');
      if (!/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(path)) return;
      e.preventDefault();
      // 不存在的路径仍留在过滤框；存在的文件复用文件树打开通道。
      void fileStat(path).then(stat => {
        // 打开成功即清空过滤/路径词：否则旧路径字符串会把新的根行过滤掉，树区永久空白。
        this.clearFilter();
        this.applyFilter();
        if (this.actions.onOpenPath) this.actions.onOpenPath(path, stat.isDir);
        else if (!stat.isDir) this.actions.onOpenFile(path);
      }).catch(() => {
        this.actions.onNotify?.(tf('tree.pathInvalid', path));
      });
    });
    this.filterInput.addEventListener('input', () => {
      const value = this.filterInput.value.trim().toLowerCase();
      if (!value) {
        // 清空即时恢复（不等防抖窗口）：保持「清空 = 立即还原」的既有交互语义
        if (this.filterTimer) { clearTimeout(this.filterTimer); this.filterTimer = null; }
        this.filter = '';
        this.applyFilter();
        return;
      }
      this.filter = value;
      if (this.filterTimer) clearTimeout(this.filterTimer);
      else this.applyFilter(); // 突发首个事件立即生效（leading）
      this.filterTimer = setTimeout(() => {
        this.filterTimer = null;
        this.applyFilter(); // 静默 150ms 后落最终值（trailing）
      }, 150);
    });
    filterWrap.appendChild(this.filterInput);
    this.container.appendChild(filterWrap);
    this.listHost = document.createElement('div');
    this.listHost.className = 'tree-list';
    this.listHost.addEventListener('contextmenu', e => {
      if ((e.target as HTMLElement).closest('.tr-row')) return;
      e.preventDefault();
      this.actions.onContextBlank?.(e.clientX, e.clientY);
    });
    this.container.appendChild(this.listHost);
    const rootPaths = this.roots.map(r => r.path);
    const rootsChanged = rootPaths.length !== this.renderedRootPaths.length
      || rootPaths.some((p, i) => p !== this.renderedRootPaths[i]);
    if (rootsChanged) {
      // 切根：旧过滤词/路径词与旧缓存一律作废，避免新根被幽灵过滤词隐藏。
      this.expanded.clear();
      this.filter = '';
      this.preFilterCollapsed = null;
      this.entries.clear();
      this.errorDirs.clear();
    }
    // 同根刷新把过滤状态回填输入框；根已切换则保持清空
    this.filterInput.value = this.filter;
    // 先落定根快照再 await：并发重建看到相同根时不再误判 rootsChanged 而清空展开态。
    this.renderedRootPaths = rootPaths;
    if (this.roots.length === 0) {
      // 空态（无目录上下文时不列举任何文件）
      this.renderEmptyState();
      return;
    }
    for (const root of this.roots) {
      const nodeKey = root.path;
      const rootNode = this.makeNode(nodeKey, root.label, true, 0, null);
      this.listHost.appendChild(rootNode);
      const shouldExpand = rootsChanged ? this.defaultExpandRoots : this.expanded.has(nodeKey);
      if (shouldExpand) {
        this.expanded.add(nodeKey);
        await this.expandInto(rootNode, nodeKey, 0);
      } else {
        rootNode.classList.add('collapsed');
        rootNode.querySelector(':scope > .tr .tr-arrow')?.classList.add('collapsed');
      }
    }
    this.applyFilter();
    this.actions.onExpansionChange?.(this.expandedDirs());
  }

  /** 重建（删除/新建/重命名文件后刷新用） */
  async refresh(roots?: TreeRoot[], options?: { expandRoots?: boolean }): Promise<void> {
    if (roots) this.roots = roots;
    if (options?.expandRoots !== undefined) this.defaultExpandRoots = options.expandRoots;
    this.cache.clear();
    this.entries.clear();
    this.errorDirs.clear();
    this.allRows = [];
    this.multiSel.clear();
    await this.render();
  }

  /**
   * 统一过滤：单一机制，渲染期生效。
   * - 文件行：按名命中显隐；
   * - 目录组：子树（已物化部分）内有命中则显示并自动展开，否则隐藏；
   *   目录名自身命中亦保留（便于定位未展开的目录）。
   * 懒加载限制：仅对已加载的行生效，不触发磁盘递归扫描（性能红线）。
   */
  private applyFilter(): void {
    const f = this.filter;
    if (!f) {
      for (const r of this.allRows) r.el.style.display = '';
      if (this.preFilterCollapsed) {
        for (const [path, g] of this.groupEls) {
          const collapsed = this.preFilterCollapsed.has(path);
          g.group.classList.toggle('collapsed', collapsed);
          g.row.querySelector('.tr-arrow')?.classList.toggle('collapsed', collapsed);
          if (collapsed) this.expanded.delete(path);
        }
        this.preFilterCollapsed = null;
      }
      this.updateEmptyState();
      return;
    }
    if (!this.preFilterCollapsed) {
      this.preFilterCollapsed = new Set(this.groupOrder.filter(path => {
        const g = this.groupEls.get(path)!;
        return g.group.classList.contains('collapsed') || !this.expanded.has(path);
      }));
    }
    for (const r of this.allRows) {
      if (!r.isDir) r.el.style.display = r.name.toLowerCase().includes(f) ? '' : 'none';
    }
    // 目录组自底向上：groupOrder 为创建序（父组创建必先于其子组），逆序即子先于父——
    // 每组只查 childRows 索引判断「有可见子行」，不再 querySelectorAll 全树遍历
    for (let i = this.groupOrder.length - 1; i >= 0; i--) {
      const path = this.groupOrder[i]!;
      const g = this.groupEls.get(path)!;
      const row = g.row;
      const kids = this.childRows.get(path);
      const anyVisible = !!kids && kids.some(k => (this.rowByKey.get(k)?.el.style.display ?? '') !== 'none');
      const name = (this.rowByKey.get(path)?.name ?? '').toLowerCase();
      row.style.display = anyVisible || name.includes(f) ? '' : 'none';
      if (anyVisible) {
        g.group.classList.remove('collapsed');
        row.querySelector('.tr-arrow')?.classList.remove('collapsed');
      }
    }
    this.updateEmptyState();
  }

  /** 清空过滤词与过滤前的折叠快照（切根、路径框回车成功） */
  private clearFilter(): void {
    this.filter = '';
    this.preFilterCollapsed = null;
    if (this.filterInput) this.filterInput.value = '';
    if (this.filterTimer) { clearTimeout(this.filterTimer); this.filterTimer = null; }
  }

  /** 当前应展示的可见空态（无则 null） */
  private emptyReason(): FileTreeEmptyReason | null {
    if (this.roots.length === 0) return 'no-root';
    const root = this.roots[0]!;
    if (this.errorDirs.has(root.path) && this.expanded.has(root.path)) return 'access-denied';
    const rows = this.allRows.filter(r => r.key !== root.path);
    if (this.filter) {
      if (!this.entries.has(root.path) && rows.length === 0) return null; // 首次枚举尚未回来，先不亮空态
      return rows.some(r => r.el.style.display !== 'none') ? null : 'filter-no-match';
    }
    if (!this.expanded.has(root.path)) return null;
    const entries = this.entries.get(root.path);
    if (!entries) return null;
    if (entries.length === 0) return 'empty-dir';
    if (entries.every(e => !e.isDir && e.binary) && !this.showAllFiles) return 'all-binary';
    return null;
  }

  /** 渲染可见空态卡片（每类空态都给原因文字与可执行恢复入口，绝不空白） */
  private updateEmptyState(): void {
    if (!this.listHost) return;
    const existing = this.listHost.querySelector<HTMLElement>(':scope > .tr-empty');
    const reason = this.emptyReason();
    if (!reason || reason === 'no-root') {
      existing?.remove();
      return;
    }
    if (existing?.dataset.reason === reason) return;
    existing?.remove();
    this.renderEmptyState(reason);
  }

  private renderEmptyState(reason?: FileTreeEmptyReason): void {
    const resolved = reason ?? this.emptyReason();
    if (!resolved || resolved === 'no-root' || !this.listHost) return;
    this.listHost.querySelector(':scope > .tr-empty')?.remove();
    const card = document.createElement('div');
    card.className = 'tr-empty';
    card.dataset.reason = resolved;
    const title = document.createElement('div');
    title.className = 'tr-empty-title';
    card.appendChild(title);
    const button = (labelKey: string, action: () => void): void => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tr-empty-btn';
      btn.textContent = t(labelKey);
      btn.addEventListener('click', action);
      card.appendChild(btn);
    };
    switch (resolved) {
      case 'empty-dir':
        title.textContent = t('tree.emptyDir');
        break;
      case 'all-binary':
        title.textContent = t('tree.allBinary');
        button('tree.showAll', () => {
          this.actions.onShowAllChange?.(true);
          void this.setShowAllFiles(true);
        });
        break;
      case 'filter-no-match':
        title.textContent = t('tree.filterNone');
        button('tree.clearFilter', () => {
          this.clearFilter();
          this.applyFilter();
          this.filterInput.focus();
        });
        break;
      case 'access-denied':
        title.textContent = t('tree.accessDenied');
        button('tree.refresh', () => { void this.refresh(); });
        break;
    }
    this.listHost.appendChild(card);
  }

  /** 展开态目录（根优先 + 已展开目录按展开序），供宿主声明目录监听集合 */
  expandedDirs(): string[] {
    const out: string[] = [];
    for (const root of this.roots) out.push(root.path);
    for (const dir of this.expanded) if (!out.includes(dir)) out.push(dir);
    return out;
  }

  /** 把窗口/后端的目录变更归一化为现有行键（Windows 盘符不区分大小写） */
  private dirKeyOf(dir: string): string | null {
    const norm = (p: string): string => {
      let s = p.trim();
      if (isWinPath(s)) s = s.replace(/\//g, '\\');
      if (s.length > 3) s = s.replace(/[\\/]+$/, '');
      return isWinPath(s) ? s.toLowerCase() : s;
    };
    const target = norm(dir);
    for (const root of this.roots) if (norm(root.path) === target) return root.path;
    for (const key of this.groupEls.keys()) if (norm(key) === target) return key;
    return null;
  }

  private isDescendantDir(parent: string, child: string): boolean {
    const norm = (p: string): string => {
      let s = p.trim();
      if (isWinPath(s)) s = s.replace(/\//g, '\\');
      if (s.length > 3) s = s.replace(/[\\/]+$/, '');
      return isWinPath(s) ? s.toLowerCase() : s;
    };
    const parentNorm = norm(parent);
    const childNorm = norm(child);
    const sep = parentNorm.includes('\\') ? '\\' : '/';
    return childNorm.startsWith(parentNorm.endsWith(sep) ? parentNorm : parentNorm + sep);
  }

  /** 删除某个目录行的已物化子孙索引（重新枚举前清理，避免游离行污染高亮） */
  private pruneSubtree(key: string): void {
    const removed = new Set<string>();
    const walk = (parent: string): void => {
      for (const child of this.childRows.get(parent) ?? []) {
        removed.add(child);
        walk(child);
      }
    };
    walk(key);
    for (const k of removed) {
      this.rowByKey.delete(k);
      this.groupEls.delete(k);
      this.childRows.delete(k);
      const index = this.groupOrder.indexOf(k);
      if (index >= 0) this.groupOrder.splice(index, 1);
    }
    this.childRows.set(key, []);
    this.allRows = this.allRows.filter(r => !removed.has(r.key));
  }

  private depthOf(row: HTMLElement): number {
    return Math.max(0, Math.round((parseInt(row.style.paddingLeft, 10) - 2) / 18));
  }

  /**
   * 定向增量刷新：只重读受影响目录并原地重建其子容器，保留其它目录展开态、
   * 过滤框焦点/值与活动文件高亮，不做全树重建。
   */
  refreshDirs(dirs: string[]): Promise<void> {
    if (!dirs.length) return Promise.resolve();
    // 按树串行：后发的定向刷新排队等前一次结束，不会两次同时删建同一目录的持有者
    const run = this.refreshQueue.then(() => this.refreshDirsNow(dirs));
    this.refreshQueue = run.catch(() => undefined);
    return run;
  }

  private async refreshDirsNow(dirs: string[]): Promise<void> {
    const targets = new Set<string>();
    for (const dir of dirs) {
      const key = this.dirKeyOf(dir);
      if (key) targets.add(key);
    }
    if (!targets.size) return;
    const gen = this.renderGen;
    // 父目录先刷新（会重建整棵子树），随后再刷新其下被点名的子目录
    const ordered = [...targets].sort((a, b) => a.length - b.length);
    const active = this.activePath;
    for (const key of ordered) {
      const dirToken = this.beginDirRefresh(key);
      this.cache.delete(key);
      this.entries.delete(key);
      this.errorDirs.delete(key);
      const rec = this.groupEls.get(key);
      const group = rec?.group;
      if (!group) continue;
      if (!this.expanded.has(key)) {
        // 折叠目录若已物化过子行：缓存已删，留着旧行会让下次展开直接复用旧列表——一并摘掉，展开时重新列目录
        const stale = group.querySelector(':scope > .tr-children');
        if (stale) {
          this.pruneSubtree(key);
          stale.remove();
        }
        continue;
      }
      const holder = group.querySelector(':scope > .tr-children');
      if (!holder) continue;
      this.pruneSubtree(key);
      holder.remove();
      await this.expandInto(group, key, this.depthOf(rec!.row), dirToken);
      if (gen !== this.renderGen) return; // 全量重建接管：定向刷新就地作废
      if (this.dirGen.get(key) !== dirToken) continue; // 更新的刷新已接管该目录
    }
    // 目标目录下未点名的已展开后代：用未失效的缓存原地补回行，保持展开态与内容
    for (const key of [...this.expanded]) {
      if (targets.has(key)) continue;
      if (!ordered.some(parent => this.isDescendantDir(parent, key))) continue;
      const rec = this.groupEls.get(key);
      if (!rec) continue;
      const holder = rec.group.querySelector(':scope > .tr-children');
      if (holder && holder.childElementCount > 0) continue;
      const dirToken = this.beginDirRefresh(key);
      await this.expandInto(rec.group, key, this.depthOf(rec.row), dirToken);
      if (gen !== this.renderGen) return;
      if (this.dirGen.get(key) !== dirToken) continue;
    }
    this.setActive(active, { reveal: false });
    this.applyFilter();
    this.actions.onExpansionChange?.(this.expandedDirs());
  }

  /** 开启某目录的新一代定向刷新：返回本代次号，旧续体发现号变了即放弃重建。 */
  private beginDirRefresh(key: string): number {
    const gen = (this.dirGen.get(key) ?? 0) + 1;
    this.dirGen.set(key, gen);
    return gen;
  }

  private nodePath(key: string, name: string): string {
    const sep = key.includes('\\') && !key.includes('/') ? '\\' : '/';
    return key.endsWith('/') || key.endsWith('\\') ? key + name : key + sep + name;
  }

  /** 高亮当前活动文件行（.tr.active；键 = 行 title 存的完整路径）。
   *  目录只在手动点击时展开：默认只记录与高亮，不替用户打开任何目录；
   *  显式传 reveal:true 才做一次单层展开定位（不递归展开子目录）。 */
  setActive(path: string | null, options: { reveal?: boolean } = {}): void {
    this.activePath = path;
    for (const r of this.allRows) r.el.classList.remove('active');
    if (!path) return;
    const hit = this.rowByKey.get(path);
    if (hit) {
      hit.el.classList.add('active');
      const root = this.roots[0];
      if (root && !this.expanded.has(root.path) && options.reveal === true && this.pendingReveal !== path) {
        // 行仍在 DOM 但根被收起：自动跟随打开同目录文件时重新展开根（单层）
        this.pendingReveal = path;
        void this.reveal(path, { singleLevel: true, onlyIfActive: true }).catch(() => undefined).finally(() => {
          if (this.pendingReveal === path) this.pendingReveal = null;
        });
      }
      return;
    }
    if (options.reveal !== true || this.pendingReveal === path) return;
    this.pendingReveal = path;
    void this.reveal(path, { singleLevel: true, onlyIfActive: true }).catch(() => undefined).finally(() => {
      if (this.pendingReveal === path) this.pendingReveal = null;
    });
  }

  /**
   * 定位到文件（目录跟随）：逐级展开祖先目录、滚动并高亮。
   * singleLevel 只展开根首层（自动跟随，性能受控）。
   * 返回 false 表示文件不在当前本地根之下（调用方据此换根重建后重试）；
   * 在根下则尽力而为（个别目录读取失败时仍返回 true，仅定位不到行）。
   */
  async reveal(filePath: string, options: { singleLevel?: boolean; onlyIfActive?: boolean } = {}): Promise<boolean> {
    const root = this.roots[0];
    if (!root) return false;
    const segs = relativeToRoot(root.path, filePath);
    if (!segs || segs.length === 0) return false;
    // 由 setActive 发起的定位：请求路径就是当时的活动文件，等待期间活动文件被换掉后不再回写高亮
    const keepActive = options.onlyIfActive === true;
    // 清空过滤，避免目标行被过滤隐藏
    if (this.filter) {
      this.filter = '';
      this.filterInput.value = '';
      this.applyFilter();
    }
    // 显式定位：根节点收起时先展开根（懒加载首层），否则直接子文件无法定位
    if (!this.expanded.has(root.path)) {
      const rootGroup = this.groupEls.get(root.path)?.group ?? null;
      if (rootGroup) {
        this.expanded.add(root.path);
        rootGroup.classList.remove('collapsed');
        rootGroup.querySelector(':scope > .tr .tr-arrow')?.classList.remove('collapsed');
        await this.expandInto(rootGroup, root.path, 0);
      }
    }
    if (options.singleLevel) {
      const fileKey = segs.length === 1 ? this.nodePath(root.path, segs[0]!) : filePath;
      // 等待期间活动文件已换：迟到定位不回写高亮（否则会抢走新文件的活动态）
      if (keepActive && this.activePath !== filePath) return true;
      const hit = this.rowByKey.get(fileKey);
      if (hit) {
        this.setActive(fileKey);
        hit.el.scrollIntoView({ block: 'nearest' });
      }
      this.actions.onExpansionChange?.(this.expandedDirs());
      return true;
    }
    let key = root.path;
    let depth = 0;
    for (let i = 0; i < segs.length - 1; i++) {
      key = this.nodePath(key, segs[i]!);
      depth += 1;
      const group = this.groupEls.get(key)?.group ?? null;
      if (!group) return true; // 祖先目录未物化（读取失败等）：尽力而为
      this.expanded.add(key);
      group.classList.remove('collapsed');
      group.querySelector(':scope > .tr .tr-arrow')?.classList.remove('collapsed');
      if (!group.querySelector(':scope > .tr-children')) {
        await this.expandInto(group, key, depth);
      }
    }
    if (keepActive && this.activePath !== filePath) return true;
    const fileKey = this.nodePath(key, segs[segs.length - 1]!);
    const hit = this.rowByKey.get(fileKey);
    if (hit) {
      this.setActive(fileKey);
      hit.el.scrollIntoView({ block: 'nearest' });
    }
    this.actions.onExpansionChange?.(this.expandedDirs());
    return true;
  }

  /** 构造节点：目录返回 .tr-group（行 + 子容器），文件返回 .tr 行；parent=null 为根 */
  private makeNode(key: string, name: string, isDir: boolean, depth: number, parent: string | null): HTMLElement {
    const pad = 2 + depth * 18;
    const row = document.createElement('div');
    row.className = 'tr' + (isDir ? ' is-dir' : '');
    row.style.paddingLeft = `${pad}px`;
    row.title = key;
    const rec = { el: row, name, isDir, key };
    this.allRows.push(rec);
    this.rowByKey.set(key, rec);
    if (parent !== null) {
      const sibs = this.childRows.get(parent);
      if (sibs) sibs.push(key);
      else this.childRows.set(parent, [key]);
    }

    const arrow = document.createElement('span');
    arrow.className = 'tr-arrow';
    const icon = document.createElement('span');
    const label = document.createElement('span');
    label.className = 'tr-name';
    label.textContent = name;

    if (isDir) {
      arrow.innerHTML = SVG_ARROW;
      icon.className = 'tr-icon dir';
      icon.innerHTML = SVG_DIR;
      const hover = document.createElement('span');
      hover.className = 'tr-hover-new';
      const addMini = (mark: string, titleKey: string, folder: boolean): void => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'tr-mini';
        button.innerHTML = mark;
        button.title = t(titleKey);
        button.setAttribute('aria-label', t(titleKey));
        button.addEventListener('click', e => {
          e.stopPropagation();
          this.actions.onCreateHere?.(key, folder);
        });
        hover.append(button);
      };
      addMini('+', 'ctx.newFile', false);
      addMini(SVG_DIR_PLUS, 'ctx.newFolder', true);
      row.append(arrow, icon, label, hover);
      row.addEventListener('click', e => {
        e.stopPropagation();
        void this.toggle(key, row);
      });
      row.addEventListener('contextmenu', e => {
        e.preventDefault();
        e.stopPropagation();
        this.actions.onContextDir?.(key, e.clientX, e.clientY);
      });
      const group = document.createElement('div');
      group.className = 'tr-group';
      group.dataset.path = key;
      group.appendChild(row);
      this.groupEls.set(key, { group, row });
      this.groupOrder.push(key);
      if (!this.childRows.has(key)) this.childRows.set(key, []);
      if (this.expanded.has(key)) group.appendChild(this.childrenHolder(key, pad));
      return group;
    }
    arrow.innerHTML = '';
    icon.className = 'tr-icon';
    icon.innerHTML = SVG_FILE;
    row.append(arrow, icon, label);
    const kind = kindOf(name);
    if (kind) row.dataset.kind = kind;
    row.addEventListener('click', e => {
      e.stopPropagation();
      if (e.ctrlKey || e.metaKey) {
        // Ctrl+点击多选：不打开，切换选中态
        if (this.multiSel.has(key)) {
          this.multiSel.delete(key);
          row.classList.remove('msel');
        } else {
          this.multiSel.add(key);
          row.classList.add('msel');
        }
        return;
      }
      // 普通单击 = 打开：多选态随动作结束清空（残留 multiSel 使
      // 下次"比较选中文件"取到旧插入序前两个，打开了错误的一对）
      this.multiSel.clear();
      this.listHost.querySelectorAll('.msel').forEach(r => r.classList.remove('msel'));
      this.actions.onOpenFile(key);
    });
    row.addEventListener('contextmenu', e => {
      e.preventDefault();
      e.stopPropagation();
      // 多于两个时取最近加入的一对（Set 插入序末两个），与用户"最后圈定的一对"直觉一致
      const arr = Array.from(this.multiSel);
      const sel = this.multiSel.has(key) && arr.length >= 2 ? arr.slice(-2) : undefined;
      this.actions.onContextFile?.(key, e.clientX, e.clientY, sel);
    });
    return row;
  }

  /** 子容器（带参考线 --gl）；层级：行缩进 pad，参考线 pad+14 */
  private childrenHolder(key: string, pad: number): HTMLDivElement {
    let holder = this.listHost.querySelector<HTMLDivElement>(
      `[data-children-of="${CSS.escape(key)}"]`
    );
    if (!holder) {
      holder = document.createElement('div');
      holder.className = 'tr-children';
      holder.dataset.childrenOf = key;
      holder.style.setProperty('--gl', `${pad + 14}px`);
    }
    return holder;
  }

  private async toggle(key: string, row: HTMLElement): Promise<void> {
    const group = row.closest('.tr-group');
    if (this.expanded.has(key)) {
      this.expanded.delete(key);
      group?.classList.add('collapsed');
      row.querySelector('.tr-arrow')?.classList.add('collapsed');
      this.actions.onExpansionChange?.(this.expandedDirs());
      return;
    }
    this.expanded.add(key);
    group?.classList.remove('collapsed');
    row.querySelector('.tr-arrow')?.classList.remove('collapsed');
    // 已有子容器说明子节点已物化，跳过 expandInto（避免重复追加行）
    if (group?.querySelector(':scope > .tr-children')) {
      this.actions.onExpansionChange?.(this.expandedDirs());
      this.setActive(this.activePath, { reveal: false });
      return;
    }
    await this.expandInto((group as HTMLElement | null) ?? row, key, this.depthOf(row));
    this.actions.onExpansionChange?.(this.expandedDirs());
    // 手动点开目录后补上当前文件的高亮（默认收起时活动行尚未物化）
    this.setActive(this.activePath, { reveal: false });
  }

  private async expandInto(anchor: HTMLElement, key: string, depth: number, dirToken?: number): Promise<void> {
    const gen = this.renderGen; // 代际捕获：boot 双重建等并发场景下，迟到的续体其锚点已被新 render 清出 DOM
    let entries = this.entries.get(key);
    if (!entries) {
      // 缓存共享同一 Promise：并发调用者共同等待，不再返回早退留下永久空子容器。
      let pending = this.cache.get(key);
      if (!pending) {
        pending = listDir(key);
        this.cache.set(key, pending);
      }
      try {
        entries = await pending;
        if (this.cache.get(key) === pending) {
          this.entries.set(key, entries);
          this.errorDirs.delete(key);
        }
      } catch (err) {
        if (this.cache.get(key) === pending) this.cache.delete(key);
        if (gen !== this.renderGen) return;
        if (dirToken !== undefined && this.dirGen.get(key) !== dirToken) return;
        this.errorDirs.set(key, err);
        if (this.roots.some(root => root.path === key)) {
          this.updateEmptyState();
          return;
        }
        // 并发展开共用同一次列目录：别的调用方已经把错误行放进去就不再追加
        if ((this.groupEls.get(key)?.group.querySelector(':scope > .tr-children')?.childElementCount ?? 0) > 0) return;
        const errDiv = document.createElement('div');
        errDiv.className = 'tree-error';
        errDiv.textContent = tf('tree.readFail', errorText(err));
        this.appendChildren(anchor, key, [errDiv], depth);
        return;
      }
    }
    if (gen !== this.renderGen) return; // 弃置迟到行：挂到游离锚点会以影子行污染 allRows，setActive/reveal 的 find 会命中不可见行
    // 该目录已被更新一次定向刷新接管：这次读到的旧列表不得重建持有者
    if (dirToken !== undefined && this.dirGen.get(key) !== dirToken) return;
    // 同一渲染代际里另一个并发调用者已物化子行：直接复用，避免重复追加行。
    if ((this.groupEls.get(key)?.group.querySelector(':scope > .tr-children')?.childElementCount ?? 0) > 0) return;
    // 未知扩展名（text 路由且无语言标记且未判二进制）按批内容嗅探（如
    // .lkn：内容二进制但不在已知二进制扩展名表——树上显示、打开是乱码，没有展示意义）。
    // 嗅探结果写回缓存条目，与已知二进制同口径由下方过滤统一隐藏；fileTreeShowAll 仍全量
    // 展示。已知扩展名不嗅探，目录列表免 I/O 的性能约定不变；嗅探失败按保持显示回退。
    const unknown = entries.filter(e => !e.isDir && !e.binary && e.language === null && e.route === 'text');
    if (unknown.length && !this.showAllFiles) {
      try {
        const results = await contentBinary(unknown.map(e => this.nodePath(key, e.name)));
        unknown.forEach((e, i) => { if (results[i]) e.binary = true; });
      } catch { /* 嗅探失败（权限/设备路径等）：保持显示，不阻塞树 */ }
      if (gen !== this.renderGen) return;
      if (dirToken !== undefined && this.dirGen.get(key) !== dirToken) return;
      // 嗅探等待期间另一并发调用者已物化子行：直接复用，不重复追加同一批行
      if ((this.groupEls.get(key)?.group.querySelector(':scope > .tr-children')?.childElementCount ?? 0) > 0) return;
    }

    const frag = document.createDocumentFragment();
    for (const e of entries) {
      // 默认隐藏已知二进制条目（exe/dll/压缩包/音视频等）：判定来自后端 detect_fast 免嗅探标记，
      // 无额外 I/O；showAllFiles（设置 fileTreeShowAll）开启时全量展示。
      if (!e.isDir && e.binary && !this.showAllFiles) continue;
      const childKey = this.nodePath(key, e.name);
      const node = this.makeNode(childKey, e.name, e.isDir, depth + 1, key);
      frag.appendChild(node);
    }
    this.appendChildren(anchor, key, [frag], depth);
    this.applyFilter(); // 统一过滤：新物化的子节点即时生效
    this.actions.onExpansionChange?.(this.expandedDirs());
  }

  private appendChildren(anchor: HTMLElement, key: string, nodes: Node[], depth: number): void {
    const row = anchor.classList?.contains('tr')
      ? anchor
      : (anchor.querySelector(':scope > .tr') as HTMLElement | null);
    const parent = row ?? anchor;
    const holder = this.childrenHolder(key, 2 + depth * 18);
    parent.insertAdjacentElement('afterend', holder);
    for (const n of nodes) holder.appendChild(n);
  }
}
