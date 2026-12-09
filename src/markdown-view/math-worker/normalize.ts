// markdown-view/math-worker/normalize —— 公式输出的规范化。
// 公式线程里没有页面，适配器自己序列化 SVG；它的写法与页面的写法有四类只影响字符串、不影响渲染的差异：
// ① 自闭合标签（线程写 "<path …/>"，页面写 "<path …></path>"）；② 起始标签里的属性顺序；
// ③ CSS 长度的零值（页面写 "0px"，线程写 "0"）与数字写法；④ 属性值与文本里 & < > 的转义。
// 线程输出插进页面前统一成同一种写法；页面直出的字符串走同一规范化后再做字符串诊断。
// 像素比对才是最终判据，字符串一致只作辅助。
type TextRef = readonly [text: string, variant: string];
export type { TextRef };

/**
 * 把已经转义的写法还原成字符，之后统一按一种写法重新转义。
 * 两侧的序列化都只转义 & < > "（页面的 outerHTML 另有 &nbsp;）与数字实体，还原之后文本里不再有「已经转义好的」写法，
 * 所以重新转义时每个 & 都要转：文本本身就是「&lt;」这几个字符时（序列化成「&amp;lt;」）才不会变成一个小于号。
 */
function decode(value: string): string {
  return value.replace(/&(?:(amp|lt|gt|quot|nbsp)|#(\d+)|#x([\da-fA-F]+));/g, (_whole, name: string | undefined, decimal: string | undefined, hex: string | undefined) => {
    if (name) return { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: '\u00a0' }[name]!;
    return String.fromCodePoint(Number.parseInt(decimal ?? hex!, decimal ? 10 : 16));
  });
}

/**
 * CSS 长度写成同一种形式：零值不带单位，其余去掉多余的前导零与尾随零。
 * 紧跟在 # 或字母后面的数字属于颜色、标识符，不是长度，不动。
 */
function canonicalCss(css: string): string {
  return css.split(';').map(part => part.trim()).filter(Boolean).map(declaration => {
    const colon = declaration.indexOf(':');
    if (colon < 0) return declaration;
    return `${declaration.slice(0, colon).trim()}:${declaration.slice(colon + 1).trim().replace(/(?<![#\w.-])(-?(?:\d+\.?\d*|\.\d+))(px|em|ex|rem|%)?\b/g, (_whole, number, unit) => {
      const parsed = Number(number);
      return Object.is(parsed, -0) || parsed === 0 ? '0' : `${String(parsed)}${unit ?? ''}`;
    })}`;
  }).join(';');
}

const escapeText = (text: string): string => decode(text).replace(/&/g, '&amp;').replace(/\u00a0/g, '&nbsp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttribute = (value: string): string => decode(value).replace(/&/g, '&amp;').replace(/\u00a0/g, '&nbsp;').replace(/"/g, '&quot;');

const TAG = /<([a-zA-Z][\w:-]*)((?:\s+[\w:.-]+="[^"]*")*)\s*(\/?)>|<\/([a-zA-Z][\w:-]*)\s*>/g;
const ATTRIBUTE = /([\w:.-]+)="([^"]*)"/g;

/** 把一段公式输出（mjx-container 的 outerHTML）写成规范形式：自闭合元素写成起始标签加结束标签、属性按名字排序、
 *  CSS 长度与转义统一；嵌套结构不变。不是标签的部分按文本处理。 */
export function normalizeMathSvg(input: string): string {
  let out = '', last = 0;
  for (const match of input.matchAll(TAG)) {
    if (match.index > last) out += escapeText(input.slice(last, match.index));
    if (match[4]) out += `</${match[4]}>`;
    else {
      const attributes = [...match[2]!.matchAll(ATTRIBUTE)]
        .map(([, name, value]) => [name!, name === 'style' ? canonicalCss(decode(value!)) : escapeAttribute(value!)] as const)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const open = `<${match[1]}${attributes.map(([name, value]) => ` ${name}="${value}"`).join('')}>`;
      // 自闭合的写成起始标签加结束标签；普通的起始标签原样保留，嵌套结构不变
      out += match[3] ? `${open}</${match[1]}>` : open;
    }
    last = match.index + match[0].length;
  }
  return out + escapeText(input.slice(last));
}
