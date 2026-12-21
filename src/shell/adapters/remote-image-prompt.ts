import { t as $t, tf as $tf } from '../../common/i18n';
import { isRemoteImageUrl } from '../../markdown-view/local-image';

/** 只读文档形状：ProseMirror 节点的 descendants 子集（渲染面内核的 state.doc 直接满足）。
 *  回调返回 false 停止下降，与 ProseMirror 的约定一致。 */
export interface RemoteImageDoc {
  descendants(f: (node: { type: { name: string }; attrs: Record<string, unknown> }) => boolean): void;
}

export type RemoteImageDecision = 'block' | 'session' | 'always';

export interface RemoteImagePromptDeps {
  /** 当前全局设置是否已显式开启「加载 Markdown 远程图片」 */
  isAllowed(): boolean;
  /** 自有图床地址判定：命中者不属于需要提示的外部远程图片 */
  isOwned(src: string): boolean;
  /** 会话身份（用于临时许可与排队关闭标签复核）。 */
  sessionId?: number;
  /** 排队期间复查文档会话是否仍打开，避免关闭标签后弹窗或误授权。 */
  isCurrent?(): boolean;
  /** 可选三态选择：继续阻止 / 仅本次打开 / 始终允许。缺省回退 confirm。 */
  choose?(message: string, title: string): Promise<RemoteImageDecision>;
  confirm(message: string, title: string): Promise<boolean>;
  /** 用户确认：显式开启全局设置并持久化 */
  enable(): void;
  /** 用户选择「仅本次」时通知视图刷新当前会话显示（不写全局设置）。 */
  onSessionAllow?(): void;
}

/** 文档里是否存在不属于自有图床的外部远程图片（远程判定与图片 NodeView / 粘贴净化同一函数） */
export function hasExternalRemoteImage(doc: RemoteImageDoc, isOwned: (src: string) => boolean): boolean {
  let found = false;
  doc.descendants(node => {
    if (node.type.name !== 'image') return true;
    const src = String(node.attrs.src ?? '');
    if (isRemoteImageUrl(src) && !isOwned(src)) found = true;
    return !found;
  });
  return found;
}

export interface RemoteImagePrompter {
  /** 首次以渲染面打开且含外部远程图的文档提示一次；同一路径每进程只提示一次，多篇文档串行排队。永不拒绝。 */
  offer(path: string, doc: RemoteImageDoc, deps: RemoteImagePromptDeps): Promise<void>;
  /** 当前打开会话是否临时允许显示外部远程图片（不跨标签、重开、副本，不放宽粘贴净化）。 */
  isSessionAllowed(sessionId: number | undefined): boolean;
  /** 显式设置某个会话的临时显示许可。 */
  allowSession(sessionId: number): void;
  /** 关闭标签时清除临时显示许可。 */
  clearSession(sessionId: number): void;
}

export function createRemoteImagePrompter(): RemoteImagePrompter {
  const prompted = new Set<string>();
  const sessionAllowed = new Set<number>();
  let tail: Promise<void> = Promise.resolve();
  return {
    isSessionAllowed(sessionId) {
      return sessionId !== undefined && sessionAllowed.has(sessionId);
    },
    allowSession(sessionId) {
      sessionAllowed.add(sessionId);
    },
    clearSession(sessionId) {
      sessionAllowed.delete(sessionId);
    },
    offer(path, doc, deps) {
      // 已经允许（全局或本会话临时）时不算「提示过」：之后若关闭设置再打开仍会提示一次
      if (prompted.has(path) || deps.isAllowed() || (deps.sessionId !== undefined && sessionAllowed.has(deps.sessionId))) {
        return Promise.resolve();
      }
      if (!hasExternalRemoteImage(doc, deps.isOwned)) return Promise.resolve();
      prompted.add(path);
      const turn = tail.then(async () => {
        // 排队期间标签已关闭或前一篇已开启全局设置：不再弹窗
        if (deps.isCurrent && !deps.isCurrent()) return;
        if (deps.isAllowed()) return;
        if (deps.sessionId !== undefined && sessionAllowed.has(deps.sessionId)) return;
        // 提示里点名文档：路径最后一段（草稿的 draft:// 标识同样取其尾段），排队后的提示也能辨认来源
        const name = path.split(/[\\/]/).pop() || path;
        const decision: RemoteImageDecision = deps.choose
          ? await deps.choose($tf('md.remoteImagesPrompt', name), $t('md.remoteImagesTitle'))
          : (await deps.confirm($tf('md.remoteImagesPrompt', name), $t('md.remoteImagesTitle')) ? 'always' : 'block');
        if (deps.isCurrent && !deps.isCurrent()) return;
        if (decision === 'always') {
          deps.enable();
        } else if (decision === 'session' && deps.sessionId !== undefined) {
          sessionAllowed.add(deps.sessionId);
          deps.onSessionAllow?.();
        }
      });
      tail = turn.then(() => undefined, () => undefined);
      return tail;
    },
  };
}
