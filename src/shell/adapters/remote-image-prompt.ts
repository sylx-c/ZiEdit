import { t as $t, tf as $tf } from '../../common/i18n';
import { isRemoteImageUrl } from '../../markdown-view/local-image';

/** 只读文档形状：ProseMirror 节点的 descendants 子集（渲染面内核的 state.doc 直接满足）。
 *  回调返回 false 停止下降，与 ProseMirror 的约定一致。 */
export interface RemoteImageDoc {
  descendants(f: (node: { type: { name: string }; attrs: Record<string, unknown> }) => boolean): void;
}

export interface RemoteImagePromptDeps {
  /** 当前全局设置是否已显式开启「加载 Markdown 远程图片」 */
  isAllowed(): boolean;
  /** 自有图床地址判定：命中者不属于需要提示的外部远程图片 */
  isOwned(src: string): boolean;
  confirm(message: string, title: string): Promise<boolean>;
  /** 用户确认：显式开启全局设置并持久化 */
  enable(): void;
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
}

export function createRemoteImagePrompter(): RemoteImagePrompter {
  const prompted = new Set<string>();
  let tail: Promise<void> = Promise.resolve();
  return {
    offer(path, doc, deps) {
      // 已经允许时不算「提示过」：用户没对这篇做过选择，之后若关闭设置再打开仍会提示一次
      if (prompted.has(path) || deps.isAllowed()) return Promise.resolve();
      if (!hasExternalRemoteImage(doc, deps.isOwned)) return Promise.resolve();
      prompted.add(path);
      const turn = tail.then(async () => {
        // 排队期间前一篇的确认已开启全局设置：这一篇不再弹窗
        if (deps.isAllowed()) return;
        // 提示里点名文档：路径最后一段（草稿的 draft:// 标识同样取其尾段），排队后的提示也能辨认来源
        const name = path.split(/[\\/]/).pop() || path;
        if (await deps.confirm($tf('md.remoteImagesPrompt', name), $t('md.remoteImagesTitle'))) deps.enable();
      });
      tail = turn.then(() => undefined, () => undefined);
      return tail;
    },
  };
}
