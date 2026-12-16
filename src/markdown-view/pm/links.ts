// pm/links.ts —— 统一 PM 面的链接路由判决（「链接仍可使用」 安全阅读；承接旧 routeLinkHref 的口径）。
//
// 不变量：
// - DOM 里的链接是惰性描述（<a data-md-link> 不带 href，见 schema.ts），WebView 永不因点击离开应用；
//   目标地址一律从 PM 文档里的 link 标记取，不读 DOM 属性。
// - 目标分类与是否打开的判决是纯函数，便于单测；执行（系统浏览器 / 新标签 / 页内锚点 / 链接卡）由 MarkdownSurface 完成。
// - 危险协议（javascript:/vbscript:/data: 等）在解析期已被 markdown-it validateLink 拒为 raw；这里是最后一道闸：
//   即便地址经「编辑地址」被改成危险协议，也不得成为路由目标。

export type LinkTarget =
  /** 页内锚点：滚到同 id 的标题 */
  | { kind: 'anchor'; id: string }
  /** http(s) / mailto / tel：交系统浏览器（应用进程零网络） */
  | { kind: 'external'; url: string }
  /** 相对 .md 文档（已去掉 ?query / #fragment，并还原百分号编码）：新标签打开，基点 = 当前文档目录 */
  | { kind: 'markdown'; href: string }
  /** 其余相对引用（./file.zip、其它协议名等）与绝对 / UNC 地址（\\server\share、C:\、/ 根相对）：不导航 */
  | { kind: 'unsupported'; href: string };

const EXTERNAL_HREF = /^(?:https?:|mailto:|tel:)/i;
const MD_HREF = /\.md(?:[?#].*)?$/i;
const UNSAFE_SCHEME = /^(?:javascript|vbscript|data|file|about|blob):/i;
/** 盘符、根相对与 UNC（含反斜杠写法）：相对 .md 链接只认相对地址——点一下文档里的链接不得让应用去读任意本地路径或网络共享。 */
const ABSOLUTE_HREF = /^(?:[a-z]:|[/\\])/i;

/** markdown-it 把非 ASCII 地址规范化成百分号编码；拼磁盘路径前还原（非法编码按字面保留）。 */
export function decodeLinkRef(ref: string): string {
  try { return decodeURIComponent(ref); } catch { return ref; }
}

/** 判定协议前剔除控制字符：`\x01javascript:` 这类前导控制字符不改变浏览器对协议的解析，却能让前缀匹配落空。 */
const schemeOf = (raw: string): string => raw.split('').filter(ch => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127).join('');

/** 把链接地址分类；空地址返回 null。 */
export function classifyLink(href: string): LinkTarget | null {
  const raw = href.trim();
  if (!raw) return null;
  if (UNSAFE_SCHEME.test(schemeOf(raw))) return { kind: 'unsupported', href: raw };
  if (raw.startsWith('#')) {
    let id = raw.slice(1);
    try { id = decodeURIComponent(id); } catch { /* 保留原样：非法百分号编码按字面 id 找 */ }
    return { kind: 'anchor', id };
  }
  if (EXTERNAL_HREF.test(raw)) return { kind: 'external', url: raw };
  if (ABSOLUTE_HREF.test(raw)) return { kind: 'unsupported', href: raw };
  if (!MD_HREF.test(raw)) return { kind: 'unsupported', href: raw };
  // 解码后再判一次：反斜杠可能已被 markdown-it 编码成 %5C
  const relative = decodeLinkRef(raw.replace(/[?#].*$/, ''));
  return ABSOLUTE_HREF.test(relative) ? { kind: 'unsupported', href: raw } : { kind: 'markdown', href: relative };
}

export interface LinkGesture {
  /** true = 即时渲染（可编辑面）；false = 渲染预览（只读面） */
  interactive: boolean;
  /** Ctrl / Cmd 按下 */
  ctrl: boolean;
}

/** 一次点击对链接做什么。 */
export type LinkAction = 'open' | 'card' | 'ignore';

/**
 * 判决（与只读保留能力一致）：
 * - 页内锚点、相对 .md 文档：两种形态下单击即打开；
 * - 外链：渲染预览普通单击即交系统浏览器；即时渲染普通单击出链接卡（地址 / 打开 / 编辑 / 取消），Ctrl/Cmd+单击直开；
 * - 不支持的目标：渲染预览不动作（由宿主提示），即时渲染仍出链接卡（可复制地址，不可打开）。
 */
export function linkActionFor(target: LinkTarget, gesture: LinkGesture): LinkAction {
  switch (target.kind) {
    case 'anchor':
    case 'markdown':
      return 'open';
    case 'external':
      if (!gesture.interactive || gesture.ctrl) return 'open';
      return 'card';
    case 'unsupported':
      return gesture.interactive ? 'card' : 'ignore';
  }
}

/** 「编辑地址」的新地址是否可写回文档：空串或危险协议拒绝（相对路径等非跳转目标仍是合法链接，只是点击不导航）。 */
export function isAcceptableLinkAddress(href: string): boolean {
  const raw = href.trim();
  return !!raw && !UNSAFE_SCHEME.test(schemeOf(raw));
}
