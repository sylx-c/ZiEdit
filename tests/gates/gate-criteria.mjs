// gate-criteria.mjs — 门禁判据里可以脱离 WebView2 单测的部分（纯函数，以及经 .toString() 注入页面的自包含探针函数）。
// 各门禁脚本在模块顶层就会启动应用，vitest 无法导入；判据逻辑收在这里，由 tests/gates/gate-criteria.test.ts 直接验证，
// 门禁只负责取数与调用。约定：本模块不得有启动应用、读写剪贴板之类的副作用；页面侧函数不能引用模块作用域。
import zlib from 'node:zlib';

// ── CF_HTML（poc-webview2-clipboard）────────────────────────────────────────────────────────────────────────────
const CFHTML_HEADER = 'Version:0.9\r\nStartHTML:0000000000\r\nEndHTML:0000000000\r\nStartFragment:0000000000\r\nEndFragment:0000000000\r\n';
const CFHTML_PRE = '<html><body>\r\n<!--StartFragment-->', CFHTML_POST = '<!--EndFragment-->\r\n</body></html>';
const utf8Length = value => Buffer.byteLength(value, 'utf8');

/** 合规的 CF_HTML（Chromium/IE 解析器要求 Version/StartHTML/EndHTML/StartFragment/EndFragment 头，偏移按 UTF-8 字节计）。
 *  头里四个字段从模板起就是 10 位数字：数值代进去头长不变，按模板长度算出的偏移即最终偏移。
 *  旧写法的占位符宽 11/9/15/13 而数值宽 10，替换后头短 8 字节，四个声明偏移一律偏大 8——
 *  严格按声明切片的消费者读到的是掐头去尾的碎片（复算实证）。 */
export function cfHtml(fragment) {
  const startHtml = utf8Length(CFHTML_HEADER), startFragment = startHtml + utf8Length(CFHTML_PRE);
  const endFragment = startFragment + utf8Length(fragment), endHtml = endFragment + utf8Length(CFHTML_POST);
  const digits = value => String(value).padStart(10, '0');
  return CFHTML_HEADER
    .replace('StartHTML:0000000000', 'StartHTML:' + digits(startHtml))
    .replace('EndHTML:0000000000', 'EndHTML:' + digits(endHtml))
    .replace('StartFragment:0000000000', 'StartFragment:' + digits(startFragment))
    .replace('EndFragment:0000000000', 'EndFragment:' + digits(endFragment))
    + CFHTML_PRE + fragment + CFHTML_POST;
}

/** 核对一份 CF_HTML 的四个声明偏移与实际字节位置；返回不符项（空数组即合规）。写进剪贴板前先过这一关。 */
export function cfHtmlOffsetProblems(data) {
  const text = data.toString('latin1'), declared = {};
  for (const name of ['StartHTML', 'EndHTML', 'StartFragment', 'EndFragment']) {
    const match = new RegExp(`(?:^|[\\r\\n])${name}:(\\d+)[\\r\\n]`).exec(text);
    declared[name] = match ? Number(match[1]) : null;
  }
  const startFragment = data.indexOf(Buffer.from('<!--StartFragment-->'));
  const actual = {
    StartHTML: data.indexOf(Buffer.from('<html>')), EndHTML: data.length,
    StartFragment: startFragment < 0 ? -1 : startFragment + utf8Length('<!--StartFragment-->'),
    EndFragment: data.indexOf(Buffer.from('<!--EndFragment-->')),
  };
  return Object.keys(actual).filter(name => declared[name] !== actual[name])
    .map(name => `${name}: declared ${declared[name]}, actual ${actual[name]}`);
}

// ── 系统剪贴板快照 / 还原（poc-webview2-clipboard）────────────────────────────────────────────────────────────
// 脚本经参数传给 pwsh -Command -STA：只用单引号（双引号会被命令行转义弄坏）。
// 输出一律压成纯 ASCII（ConvertTo-Json -EscapeHandling EscapeNonAscii）：子进程按本地代码页写管道，非 ASCII 到了 Node 会变乱码。
export const CLIPBOARD_SNAPSHOT_PS = `Add-Type -AssemblyName System.Windows.Forms;
$formats = @(); $text = $null; $files = $null; $image = $null;
$data = [System.Windows.Forms.Clipboard]::GetDataObject();
if ($null -ne $data) { $formats = @($data.GetFormats($false)) }
if ([System.Windows.Forms.Clipboard]::ContainsText()) { $text = [System.Windows.Forms.Clipboard]::GetText([System.Windows.Forms.TextDataFormat]::UnicodeText) }
if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) { $files = @([System.Windows.Forms.Clipboard]::GetFileDropList() | ForEach-Object { [string]$_ }) }
if ([System.Windows.Forms.Clipboard]::ContainsImage()) { $img = [System.Windows.Forms.Clipboard]::GetImage(); $ms = New-Object System.IO.MemoryStream; $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); $image = [Convert]::ToBase64String($ms.ToArray()) }
@{ formats = $formats; text = $text; files = $files; image = $image } | ConvertTo-Json -Depth 3 -Compress -EscapeHandling EscapeNonAscii`;

export const CLIPBOARD_RESTORE_PS = `Add-Type -AssemblyName System.Windows.Forms;
$snap = [Console]::In.ReadToEnd() | ConvertFrom-Json;
$d = New-Object System.Windows.Forms.DataObject;
if ($null -ne $snap.text) { $d.SetText([string]$snap.text, [System.Windows.Forms.TextDataFormat]::UnicodeText) }
if ($snap.files) { $list = New-Object System.Collections.Specialized.StringCollection; foreach ($f in $snap.files) { [void]$list.Add([string]$f) }; $d.SetFileDropList($list) }
if ($snap.image) { $bytes = [Convert]::FromBase64String([string]$snap.image); $ms = New-Object System.IO.MemoryStream(,$bytes); $d.SetImage([System.Drawing.Image]::FromStream($ms)) }
if (@($d.GetFormats()).Count -eq 0) { [System.Windows.Forms.Clipboard]::Clear() } else { [System.Windows.Forms.Clipboard]::SetDataObject($d, $true) }
'restored'`;

export const CLIPBOARD_CLEAR_PS = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::Clear(); 'cleared'`;

/** 把 JSON 压成纯 ASCII：非 ASCII 字符（含代理对）一律写成 \\u 转义，任何代码页下字节都一致。 */
export function asciiJson(value) {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
}

// ── 图片记录合并（gate-md-images）────────────────────────────────────────────────────────────────────────────
/** 合并键：源码地址（被阻止 / 未解析时为空 → '(empty)'）。 */
export const imageRecordKey = record => String(record.src || '').replace(/\\/g, '/') || '(empty)';
/** 记录是否到了终态：加载结束，且已解码、加载完成或失败落地三者居其一。 */
export const imageRecordSettled = record => !record.loading && (record.w > 0 || !!record.complete || !!record.broken);

/** 把一次采集到的图片记录并入 seen：终态记录覆盖旧记录；仍在加载的记录只在旧记录也未到终态时才覆盖。
 *  迟到的失败标记必须能顶掉加载中的记录（旧条件按字符串 '1' 比较布尔字段，永远不成立）；
 *  反过来，节点重渲染时短暂回到加载态的记录不得顶掉已解码的记录。 */
export function mergeImageRecord(seen, record) {
  const key = imageRecordKey(record), old = seen.get(key);
  if (!old || imageRecordSettled(record) || !imageRecordSettled(old)) seen.set(key, record);
}

// ── 查找计数（gate-md-navigation）──────────────────────────────────────────────────────────────────────────────
// 计数文案只有两种语言、两种形态：zh-CN「第 i / N 处」「共 N 处」，en-US「i of N」「N matches」。
const FIND_COUNT_PATTERNS = [/^第\s*(\d+)\s*\/\s*(\d+)\s*处$/, /^共\s*(\d+)\s*处$/, /^(\d+)\s+of\s+(\d+)$/, /^(\d+)\s+matches?$/];

/** 查找计数是否为「确实命中」：整个文案恰好是一个正数计数。空串（宿主未计数）、未找到、错误文案都不算。 */
export function findCountIsPositive(text) {
  const value = String(text ?? '').trim();
  for (const pattern of FIND_COUNT_PATTERNS) {
    const match = pattern.exec(value);
    if (!match) continue;
    const numbers = match.slice(1).map(Number);
    return numbers.every(n => n >= 1) && (numbers.length < 2 || numbers[0] <= numbers[1]);
  }
  return false;
}

/** 页面侧（自包含，gate-md-navigation）：查找回车后的落点。hitInView：命中首尾两个文档位置的可视矩形都落在 .md-pm-scroll 的可视区内。
 *  选区对应不到排版位置时返回 null——不猜。sameRoot 对照的是本门采集时存下的 window.__nav.root。 */
export function pmFindLanded() {
  const surface = window.__zieditTest?.getMarkdownSurface?.();
  /** @type {any} */
  const view = surface?.kernel?.view;
  const scroller = document.querySelector('.md-pm-scroll');
  if (!view || !scroller) return null;
  const selection = view.state.selection, firstHeading = surface?.headings?.()[0]?.text ?? null;
  let rects;
  try { rects = [selection.from, selection.to].map(pos => view.coordsAtPos(pos)); }
  catch { return null; }
  const frame = scroller.getBoundingClientRect();
  const inside = r => r.left >= frame.left - 1 && r.right <= frame.right + 1 && r.top >= frame.top - 1 && r.bottom <= frame.bottom + 1;
  const inputEl = /** @type {HTMLInputElement | null} */ (document.querySelector('.md-pm-surface .tv-bar-input'));
  return { value: inputEl?.value ?? '', scrollTop: scroller.scrollTop, hitInView: rects.every(inside),
    rects: rects.map(r => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom })), frame: { left: frame.left, right: frame.right, top: frame.top, bottom: frame.bottom },
    selected: view.state.doc.textBetween(selection.from, selection.to), firstHeading,
    inFirstHeading: selection.$from.parent.type.name === 'heading' && selection.$from.parent.textContent === firstHeading,
    sameRoot: !!window.__nav && view.dom === window.__nav.root };
}

/** 「查找确实滚到了命中处」：命中矩形在滚动容器可视区内，且 scrollTop 相对回车前动了。
 *  调用方须保证回车前命中不在视口内（首个命中在文首时，先把阅读位置挪到文档中段）——不滚就不可能进视口，scrollTop 也不可能不动。
 *  内核对「事务请求滚动但编辑器没有焦点」补了一次滚动；焦点留在查找条上的真实 Ctrl+F 正是这条路径。 */
export function findScrollProblems(landed, scrollTopBefore) {
  if (!landed) return ['find hit position unavailable'];
  const reasons = [];
  if (landed.hitInView !== true) reasons.push('find hit is not inside the scroller viewport');
  if (!(Math.abs(landed.scrollTop - scrollTopBefore) >= 1)) reasons.push(`scrollTop did not move (${scrollTopBefore} -> ${landed.scrollTop})`);
  return reasons;
}

// ── 截图像素对照（gate-md-consistency / gate-md-selection）────────────────────────────────────────────────────
/** 解码 Chromium 截图 PNG：8 位、真彩（RGB / RGBA）、非隔行。其它形态直接抛错（fail-closed），不猜。 */
export function decodePng(bytes) {
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error('not a PNG');
  let offset = 8, width = 0, height = 0, depth = 0, colorType = 0, interlace = 0;
  const idat = [];
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset), type = bytes.toString('latin1', offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); depth = data[8]; colorType = data[9]; interlace = data[12]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const channels = { 2: 3, 6: 4 }[colorType];
  if (!width || !height || depth !== 8 || !channels || interlace !== 0) throw new Error(`unsupported PNG: ${width}x${height} depth=${depth} colorType=${colorType} interlace=${interlace}`);
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = width * channels, pixels = Buffer.allocUnsafe(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], row = y * stride, up = row - stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? pixels[row + x - channels] : 0, b = y ? pixels[up + x] : 0, c = x >= channels && y ? pixels[up + x - channels] : 0;
      let value = raw[y * (stride + 1) + 1 + x];
      if (filter === 1) value += a;
      else if (filter === 2) value += b;
      else if (filter === 3) value += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter !== 0) throw new Error(`unsupported PNG filter ${filter} at row ${y}`);
      pixels[row + x] = value & 255;
    }
  }
  const rgba = Buffer.allocUnsafe(width * height * 4);
  for (let i = 0, j = 0; i < width * height; i++, j += channels) {
    rgba[i * 4] = pixels[j]; rgba[i * 4 + 1] = pixels[j + 1]; rgba[i * 4 + 2] = pixels[j + 2]; rgba[i * 4 + 3] = 255;
  }
  return { width, height, data: rgba };
}

/** 逐像素比较两张同尺寸截图的 RGB 通道（截图不透明，alpha 不参与）。region 为像素包围盒（左上含、右下不含），缺省整幅。
 *  changed：任一通道不同的像素数；strong：通道差达到 strongDelta 的像素数；maxChannelDelta：最大单通道差。 */
export function diffRgba(a, b, { region = null, strongDelta = 256 } = {}) {
  if (a.width !== b.width || a.height !== b.height) throw new Error(`screenshot dimensions differ: ${a.width}x${a.height} vs ${b.width}x${b.height}`);
  const left = region ? Math.max(0, Math.floor(region.left)) : 0, top = region ? Math.max(0, Math.floor(region.top)) : 0;
  const right = region ? Math.min(a.width, Math.ceil(region.right)) : a.width, bottom = region ? Math.min(a.height, Math.ceil(region.bottom)) : a.height;
  let changed = 0, strong = 0, maxChannelDelta = 0;
  const box = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
  for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
    const i = (y * a.width + x) * 4;
    const delta = Math.max(Math.abs(a.data[i] - b.data[i]), Math.abs(a.data[i + 1] - b.data[i + 1]), Math.abs(a.data[i + 2] - b.data[i + 2]));
    if (!delta) continue;
    changed++;
    if (delta >= strongDelta) strong++;
    if (delta > maxChannelDelta) maxChannelDelta = delta;
    if (x < box.left) box.left = x; if (y < box.top) box.top = y;
    if (x + 1 > box.right) box.right = x + 1; if (y + 1 > box.bottom) box.bottom = y + 1;
  }
  return { width: a.width, height: a.height, pixels: Math.max(0, right - left) * Math.max(0, bottom - top), changed, strong, maxChannelDelta,
    bbox: changed ? box : null };
}

/** 一致性门的截图像素容差。依据：同一 PM 实例在渲染预览 / 即时渲染下的两张真机截图，差异只出现在圆角抗锯齿上——
 *  冷矩阵四组（LF / CRLF × 亮 / 暗）实测亮色 8 像素（代码块卡片左右两个底圆角各 4 个）、暗色 4 像素（只有右底角），
 *  单通道差一律 ≤ 3/255；用本模块的 decodePng / diffRgba 对留存截图复算，数值与位置一致。
 *  maxChannelDelta = 8（实测的约 2.7 倍）：真实回归的通道差比它高一两个数量级——缺块 / 错位改变整块或整行文字边缘（通道差数十到数百），
 *  着色缺失落在词法单元的笔画上（数十），漏掉光标 / 选区（百余）；单通道差 ≤ 8 的小块差异肉眼不可见，算不上呈现不一致。
 *  maxChangedPixels = 64（实测的 8 倍）：截图是 1045×684，64 像素约占 0.009%。取 64 而不是贴着实测值，是因为实测只覆盖两个底圆角——
 *  换主题 / 缩放 / 软件光栅后，视口内其余圆角（代码卡片另外两个角、语言标签、行内码、引用，按每角 2–4 像素估算共约 40 像素）
 *  也可能出现同类残差，64 给它留了余量；而任何可见的回归至少改变一条边的文字边缘或一个元素的一整条边框（10² 像素量级），
 *  同时越过通道差上限。两条上限是「且」的关系：逐元素的计算样式 / 几何对照在此之前先行把关，这里只兜像素。 */
export const PIXEL_TOLERANCE = Object.freeze({ maxChangedPixels: 64, maxChannelDelta: 8 });

/** 亚像素容差（所有者 2027-01-01 决定，仅用于含表格语料的窗口开 / 关像素一致性）：两幅图各按 8×8 块取平均亮度后逐块比较。
 *  窗口模式的表格用抽样固定列宽、整篇呈现用自动布局，两者相差亚像素（实测 0.6px），文字横向相位不同导致 LCD 彩色边缘不同，肉眼不可辨。
 *  块平均把 ≤1px 的横向位移吸收掉，更大的位移或缺内容仍会超差。实测对照（paper 主题）：0.6px 位移最大块差 22.7、1px 位移 23.9、
 *  2px 位移 40.1、缺一行文字 55.0——块差 >24 的块数 ≤ 8 且最大块差 ≤ 32 把 ≤1px 与 ≥2px / 缺内容分开（2px 位移超 32 的块 33 个、缺一行 35 个）。 */
export const BLOCK_LUMINANCE_TOLERANCE = Object.freeze({ block: 8, maxBlockDelta: 24, maxBlocksOver: 8, maxAllowedDelta: 32 });
export function blockLuminanceProblems(a, b, tolerance = BLOCK_LUMINANCE_TOLERANCE) {
  if (a.width !== b.width || a.height !== b.height) throw new Error(`screenshot dimensions differ: ${a.width}x${a.height} vs ${b.width}x${b.height}`);
  const { block, maxBlocksOver, maxAllowedDelta } = tolerance;
  const blockDelta = tolerance.maxBlockDelta;
  const width = Math.floor(a.width / block) * block, height = Math.floor(a.height / block) * block;
  const cols = width / block, rows = height / block;
  const luminance = img => {
    const px = img.pixels ?? img.data, ch = img.channels ?? 4;
    const sums = new Float64Array(cols * rows);
    for (let y = 0; y < height; y++) { const row = Math.floor(y / block); for (let x = 0; x < width; x++) { const i = (y * img.width + x) * ch; sums[row * cols + Math.floor(x / block)] += (px[i] * 299 + px[i + 1] * 587 + px[i + 2] * 114) / 1000; } }
    return sums;
  };
  const la = luminance(a), lb = luminance(b);
  let worst = 0, blocksOver = 0;
  for (let i = 0; i < la.length; i++) { const d = Math.abs(la[i] - lb[i]) / (block * block); if (d > worst) worst = d; if (d > blockDelta) blocksOver++; }
  const maxBlockDelta = Math.round(worst * 100) / 100;
  const problems = [];
  if (blocksOver > maxBlocksOver) problems.push(`${blocksOver} blocks of ${block}x${block} differ by more than ${blockDelta} (budget ${maxBlocksOver}; max ${maxAllowedDelta})`);
  if (maxBlockDelta > maxAllowedDelta) problems.push(`largest ${block}x${block} block difference ${maxBlockDelta} > ${maxAllowedDelta}`);
  return { maxBlockDelta, blocksOver, problems };
}

export const pixelToleranceProblems = diff => [
  ...(diff.changed > PIXEL_TOLERANCE.maxChangedPixels ? [`${diff.changed} changed pixels > ${PIXEL_TOLERANCE.maxChangedPixels}`] : []),
  ...(diff.maxChannelDelta > PIXEL_TOLERANCE.maxChannelDelta ? [`max channel delta ${diff.maxChannelDelta} > ${PIXEL_TOLERANCE.maxChannelDelta}`] : []),
];

// ── 选区几何与可见着色（gate-md-selection）────────────────────────────────────────────────────────────────────
/** 选区的各个 client rect 是否都落在 clip（滚动容器与视口的交集）内，且有面积。
 *  零宽矩形是选区边界的正常现象（选区起点在行内元素前面时，第一个矩形宽度为 0），不算「不可见」——
 *  只要求有高度的矩形落在 clip 内；零宽矩形的 right 与 left 相同，边界检查照常。 */
export function selectionRectsWithin(rects, clip) {
  return !!clip && rects.length > 0 && rects.every(r => r.height > 0
    && r.left >= clip.left - 0.5 && r.right <= clip.right + 0.5 && r.top >= clip.top - 0.5 && r.bottom <= clip.bottom + 0.5);
}

/** 多个 client rect 的包围盒（外扩 pad 像素，吸收子像素取整），以及面积与高度。 */
export function rectBoundingBox(rects, pad = 1) {
  if (!rects.length) return null;
  const left = Math.min(...rects.map(r => r.left)) - pad, top = Math.min(...rects.map(r => r.top)) - pad;
  const right = Math.max(...rects.map(r => r.right)) + pad, bottom = Math.max(...rects.map(r => r.bottom)) + pad;
  return { left, top, right, bottom, width: right - left, height: bottom - top, area: (right - left) * (bottom - top) };
}

/** 选区着色判据的常量。strongDelta：像素算「明显变化」的单通道差门槛；选区底色与页面底色的差在四套主题下最小约 78，
 *  远高于 16，而抗锯齿抖动低于 16。minStrongFraction：着色帧相对基线在包围盒内的明显变化至少占 1/4——
 *  字形核心在两帧里同色不变，选区高亮实际覆盖约 55%–100%。caretWidthPx：文本光标按 3 CSS px 宽计（含抗锯齿边缘）。 */
export const SELECTION_PAINT = Object.freeze({ strongDelta: 16, minStrongFraction: 0.25, caretWidthPx: 3 });

/** 像素对照只在选区包围盒内进行，基线是「焦点在同一处、未选」的一帧：光标闪烁、状态栏、悬停样式都进不了盒子，
 *  与选区无关的变化无法替它通过。selected = 选区帧对基线；cleared = 清空后对同一基线。 */
export function selectionPaintFailures({ area, boxHeight, selected, cleared }) {
  if (!(area > 0)) return ['selection bounding box is empty'];
  const reasons = [], painted = selected.strong / area;
  if (!(painted >= SELECTION_PAINT.minStrongFraction)) {
    reasons.push(`selection paint covers only ${(painted * 100).toFixed(1)}% of its box (${selected.strong} of ${area} pixels changed clearly)`);
  }
  // 清空后两帧的焦点在同一处，只允许差一根光标（闪烁相位不同）
  const caretBudget = SELECTION_PAINT.caretWidthPx * Math.max(1, Math.ceil(boxHeight));
  if (cleared.strong > caretBudget) reasons.push(`selection did not clear: ${cleared.strong} pixels still differ from the baseline (caret budget ${caretBudget})`);
  return reasons;
}

// ── 保位容差（gate-scroll-position）────────────────────────────────────────────────────────────────────────────
/** 迁移到统一 PM 面之前的口径，原样恢复（gate-scroll-position.mjs）：形态往返的视口顶源码行 ≤ 1 行；切标签（含 PM 面销毁后重建）≤ 1.5 行；
 *  视口顶那一块与标题边距专项按像素对照，≤ 4px。
 *  行级容差对统一 PM 面成立，且留有余量：PM 面离开时把阅读位置换算成源码行、四舍五入到整数再还原（view-router.ts 的 switchAnchor），
 *  取整本身最多差 0.5 行；同一整数行锚在原地切换与重挂后量回的行号还差约 0.1 行（真机实测 1532.11 对 1532.00），合计上限约 0.6 行。
 *  该轮实测：形态往返 0.57–0.58 行、切标签 0.11 行、重建 0.21 行。
 *  4px 的视觉锚对照因此不直接拿切换前的位置当基线：门禁先把当前位置落到同一个整数行锚上再采基线，
 *  锚点取整的差（那 0.1 行，折算约 3px）不进这 4px，量到的只是「还原到同一行锚」本身。
 *  4px 两项在该轮没有量到——视觉锚的旧探针取不到锚（visualBefore 为 null），标题边距专项当时尚未恢复；判据按原口径恢复，待真机复核。 */
export const POSITION_TOLERANCE = Object.freeze({ modeTripLines: 1, tabReturnLines: 1.5, anchorPx: 4 });

/** 页面侧（自包含）：视口顶下方 probeOffset 像素处的正文锚——第一个底边越过探测线的顶层块里的正文元素。
 *  不做命中测试：相邻块的间距属于父容器，探测线落在间距里时 elementFromPoint 命不中任何块。
 *  返回它在 .md-prose 下的子节点路径与相对滚动容器顶边的 y；PM 面销毁重建后同一文档的路径不变。 */
export function pmTopAnchorPath(scroller, probeOffset) {
  const sc = scroller.getBoundingClientRect(), prose = scroller.querySelector('.md-prose');
  const TEXT = 'p,h1,h2,h3,h4,h5,h6,pre,table,.md-render-node,.md-code-node';
  const block = prose && [...prose.children].find(el => el.getBoundingClientRect().bottom > sc.top + probeOffset);
  if (!block) return null;
  const el = block.matches(TEXT) ? block : block.querySelector(TEXT) || block;
  const path = [];
  for (let node = el; node && node !== prose; node = node.parentElement) path.unshift([...node.parentElement.children].indexOf(node));
  return { path, text: el.textContent, y: el.getBoundingClientRect().top - sc.top };
}

/** 页面侧（自包含）：按路径找回锚点；文本对不上（文档变了）视为找不到。 */
export function pmAnchorAtPath(scroller, path, text) {
  let el = scroller.querySelector('.md-prose');
  for (const index of path) { el = el?.children[index]; if (!el) return null; }
  return el.textContent === text ? { text, y: el.getBoundingClientRect().top - scroller.getBoundingClientRect().top } : null;
}

// ── 停稳跟踪（gate-ir-settle）──────────────────────────────────────────────────────────────────────────────────
export const SETTLE_BUDGET = Object.freeze({ maxDriftPx: 4, probeOffsetPx: 24 });

/** 页面侧（自包含）：等原生平滑滚动收尾——连续 3 帧 scrollTop 不变视为停稳，上限 maxFrames 帧。 */
export function waitScrollStable(maxFrames = 120) {
  return new Promise(resolve => {
    const sc = document.querySelector('.md-pm-scroll');
    if (!sc) return resolve({ stable: false, frames: 0, scrollTop: null });
    let last = sc.scrollTop, same = 0, frames = 0;
    const tick = () => {
      const top = sc.scrollTop;
      same = Math.abs(top - last) < 0.5 ? same + 1 : 0; last = top; frames++;
      if (same >= 3 || frames > maxFrames) resolve({ stable: same >= 3, frames, scrollTop: top });
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

/** 页面侧（自包含）：跟踪一批锚点相对滚动容器顶边的屏幕 y，持续 trackMs 毫秒。
 *  锚点三类：视口顶下方 probeOffset 像素处的正文块（top）、此刻在视口内的公式（math）与表格（table）NodeView——
 *  正文块按几何取（不做命中测试，理由见 pmTopAnchorPath），NodeView 只有真的进了视口才会被跟踪，调用方须另行保证覆盖。
 *  每帧记录各锚点相对首帧的最大位移；元素脱离文档即记 lost（卸载）。返回值只含可序列化数据。 */
export function trackPmSettle(scroller, probeOffset, trackMs) {
  const sc = scroller.getBoundingClientRect();
  const inView = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.bottom > sc.top && r.top < sc.bottom; };
  const anchors = [];
  const prose = scroller.querySelector('.md-prose'), TEXT = 'p,h1,h2,h3,h4,h5,h6,pre,table,.md-render-node,.md-code-node';
  const block = prose && [...prose.children].find(el => el.getBoundingClientRect().bottom > sc.top + probeOffset);
  if (block) {
    const el = block.matches(TEXT) ? block : block.querySelector(TEXT) || block;
    anchors.push({ name: 'top', el });
  }
  for (const [name, selector] of [['math', '.md-render-node'], ['table', '.md-prose table']]) {
    const el = [...scroller.querySelectorAll(selector)].find(inView);
    if (el) anchors.push({ name, el });
  }
  for (const anchor of anchors) Object.assign(anchor, { tag: anchor.el.tagName.toLowerCase(), text: (anchor.el.textContent || '').trim().slice(0, 40), y0: null, maxDrift: 0, lost: false });
  const top0 = scroller.scrollTop, started = performance.now();
  let frames = 0, scrollWrites = 0, lastTop = top0;
  return new Promise(resolve => {
    const tick = () => {
      frames++;
      const top = scroller.scrollTop;
      if (Math.abs(top - lastTop) >= 0.5) scrollWrites++;
      lastTop = top;
      for (const anchor of anchors) {
        anchor.lost ||= !anchor.el.isConnected;
        if (!anchor.el.isConnected) continue;
        const y = anchor.el.getBoundingClientRect().top - sc.top;
        if (anchor.y0 === null) anchor.y0 = y;
        anchor.maxDrift = Math.max(anchor.maxDrift, Math.abs(y - anchor.y0));
      }
      if (performance.now() - started < trackMs) return requestAnimationFrame(tick);
      resolve({ frames, scrollWrites, scrollDelta: Math.round((scroller.scrollTop - top0) * 10) / 10,
        anchors: anchors.map(({ el, ...rest }) => rest) });
    };
    requestAnimationFrame(tick);
  });
}

/** 停稳判据：每个被跟踪的锚点位移不超过预算且未被卸载；一个锚点都取不到也算失败（空判不放行）。 */
export function pmSettleFailures(track, { maxDriftPx } = SETTLE_BUDGET) {
  if (!track || !Array.isArray(track.anchors) || track.anchors.length === 0) return ['no anchor could be tracked'];
  const reasons = [];
  for (const anchor of track.anchors) {
    if (anchor.lost) reasons.push(`${anchor.name} anchor unmounted (<${anchor.tag}> "${anchor.text}")`);
    else if (!(anchor.maxDrift <= maxDriftPx)) reasons.push(`${anchor.name} anchor drifted ${anchor.maxDrift.toFixed(1)}px > ${maxDriftPx}px (<${anchor.tag}> "${anchor.text}")`);
  }
  return reasons;
}

// ── 输入响应与辅助树规模（gate-md-surfaces / run-md-matrix）───────────────────────────────────────────────
/** 任何一笔输入从发出到生效的上限，含打开后、切换形态后的第一笔（契约 responsive-surface §2）。 */
export const INPUT_RESPONSE_MAX_MS = 300;

/** 第一笔输入的响应是否达标。取不到样本同样判失败——空判不放行。 */
export function firstInputProblems(firstInputMs, maxMs = INPUT_RESPONSE_MAX_MS) {
  if (!(Number.isFinite(firstInputMs) && firstInputMs >= 0)) return ['first input response was not measured'];
  return firstInputMs > maxMs ? [`first input took ${Math.round(firstInputMs)}ms > ${maxMs}ms`] : [];
}

/** 语料族：名字里的第一个连字符段（plain-400k → plain；dense-4m → dense）。同族语料内容形态相同、只是体量不同。 */
export const corpusFamily = name => String(name ?? '').split('-')[0] || '';

/** 辅助树规模的判据常量。ratio / slack：同族里体量最大与最小的语料相比，最大者的节点数不得超过「最小者 × ratio + slack」。
 *  读数由两部分组成：应用外壳的固定部分（菜单、工具栏、状态栏）加正文；正文若与视口成正比，大语料只会在小语料的基础上小幅浮动。
 *  整篇呈现时节点数随体量线性增长（实测：纯文本 400K 约 8 千、密集 500K 约 12 万），远超这条线。
 *  minByteRatio：族内最大体量至少是最小体量的这么多倍，增长才量得出来；不够的族不判。 */
export const AX_GROWTH = Object.freeze({ ratio: 1.5, slack: 200, minByteRatio: 4 });

/** 同族语料的辅助树节点数不得随体量增长。samples：[{ name, bytes, axNodes }]，缺读数（axNodes 不是有限数）即报出。
 *  族内只有一份语料、或体量跨度不足 minByteRatio 时不判（增长量不出来）。 */
export function axGrowthProblems(samples, { ratio = AX_GROWTH.ratio, slack = AX_GROWTH.slack, minByteRatio = AX_GROWTH.minByteRatio } = {}) {
  const reasons = [], families = new Map();
  for (const sample of samples) {
    if (!(Number.isFinite(sample?.axNodes) && sample.axNodes >= 0)) { reasons.push(`${sample?.name ?? '(unnamed)'}: accessibility tree was not measured`); continue; }
    if (!(Number.isFinite(sample.bytes) && sample.bytes > 0)) continue;
    const family = corpusFamily(sample.name);
    if (!families.has(family)) families.set(family, []);
    families.get(family).push(sample);
  }
  for (const [family, group] of families) {
    if (group.length < 2) continue;
    const smallest = group.reduce((a, b) => a.bytes <= b.bytes ? a : b), largest = group.reduce((a, b) => a.bytes >= b.bytes ? a : b);
    if (largest === smallest || largest.bytes < smallest.bytes * minByteRatio) continue;
    const allowed = smallest.axNodes * ratio + slack;
    if (largest.axNodes > allowed) reasons.push(`${family}: accessibility tree grows with corpus size (${smallest.name} ${smallest.axNodes} nodes -> ${largest.name} ${largest.axNodes} nodes, allowed ${Math.round(allowed)})`);
  }
  return reasons;
}

// ── PM 事务探针的有效性（native-gate-ac36 / gate-batch1-arrow）──────────────────────────────────────────────
/** 页面侧（自包含）：ac36 的 PM 事务探针是否还绑在当前的 EditorView 上。探针只包装安装时的那个视图；
 *  kernel.mount / unmount 会换新的 EditorView 并递增 generation，此后事务不再经过探针，样本静默停止而探针对象仍在。 */
export function readPmProbeBinding() {
  const kernel = window.__zieditTest?.getMarkdownSurface?.()?.kernel, data = globalThis.__ZIEDIT_PM_PERF_DATA__;
  return { present: !!data,
    sameGeneration: !!kernel && !!data && kernel.generation === data.viewGeneration,
    sameView: !!kernel && kernel.view === globalThis.__ZIEDIT_PM_PERF_VIEW__,
    generation: kernel?.generation ?? null, viewGeneration: data?.viewGeneration ?? null };
}

/** 探针与当前视图脱钩时返回原因，仍绑定时返回 null。 */
export function pmProbeBindingProblem(binding) {
  if (!binding?.present) return 'PM transaction probe missing (fail-closed)';
  if (!binding.sameGeneration || !binding.sameView) {
    return `PM transaction probe detached from the current EditorView (fail-closed): view remounted, generation ${binding.viewGeneration} -> ${binding.generation}`;
  }
  return null;
}

/** 长按期间 PM 事务探针的有效性：整段长按零事务、或 EditorView 中途被更换，都说明样本不是从当前视图量到的。
 *  探针对象在场不等于探针在工作——缺了这两条，事务分位为 null 也照样判 PASS。 */
export function probeHoldFailures(hold) {
  const reasons = [];
  if (!hold.segments || !(hold.segments.n > 0)) reasons.push(`${hold.keyName}: PM dispatch probe recorded no transaction during hold`);
  if (hold.viewUnchanged !== true) reasons.push(`${hold.keyName}: PM EditorView was replaced during hold (probe no longer wraps the active view)`);
  return reasons;
}

// ── 60Hz 显示环境预检与硬性滚轮/帧预算判据（废除旧 32Hz 豁免）────────────────────────────────
/** 60Hz 活跃显示环境的硬性验收阈值：稳态刷新率 ≥55Hz（帧间隔 ≤18.5ms），滚轮响应 P95 ≤50ms，交互帧 P95 ≤32ms。 */
export const HARD_60HZ_CRITERIA = Object.freeze({
  minRefreshHz: 55,
  maxSteadyFrameMs: 18.5,
  wheelResponseP95MaxMs: 50,
  frameP95MaxMs: 32,
  over34FrameTolerance: 2,
  p95RelativeToleranceMs: 2,
});

/**
 * 评估 scripts/ensure-60hz-display.ps1 -Json 输出的显示会话诊断。
 * - 锁屏（输入桌面不可访问或非 Default）→ 立即拒绝；
 * - 会话已断开（IsActive=false，没有活跃显示输出）→ 立即拒绝；
 * - 远程桌面（IsRdp）且 DWMFRAMEINTERVAL !== 15 → 立即拒绝并给出 -ApplyRdp60Hz 与 --switch-console 指引，严禁静默踢断 RDP；
 * - 实测或报告刷新率 < 55Hz → 立即拒绝；
 * - 绝不静默降级至 32Hz 豁免模式。
 */
export function evaluate60HzDisplayPreflight(info) {
  const guidance =
    '请先以管理员身份运行 `pwsh -File scripts/ensure-60hz-display.ps1 -ApplyRdp60Hz` 并重连远程桌面以启用 60Hz 合成帧率；'
    + '若确需切至物理显卡欺骗器所在的本地 60Hz console，请显式传入 `--switch-console` 确认（绝不静默踢断活跃远程桌面）。';
  if (!info || typeof info !== 'object') {
    return {
      ok: false,
      reason: '60Hz 显示环境预检失败：未获得有效诊断输出。',
      guidance,
    };
  }
  if (!info.session || typeof info.session !== 'object') {
    return { ok: false, reason: '60Hz 显示环境预检失败：诊断输出缺少会话信息。', guidance };
  }
  const session = info.session;
  // 断开的会话同样没有输入桌面，脚本会同时报 IsLocked：先按"已断开"给指引，别让用户去解锁一个没连上的会话
  if (session.IsActive === false) {
    return {
      ok: false,
      reason: '60Hz 显示环境预检失败：当前桌面会话已断开（没有活跃显示输出），无法执行活跃显示原生门禁。',
      guidance: '请重新连接远程桌面并保持会话活跃，或在本地控制台登录后重试。',
    };
  }
  if (session.IsLocked === true) {
    return {
      ok: false,
      reason: '60Hz 显示环境预检失败：检测到桌面会话处于锁屏状态，无法执行活跃显示原生门禁。',
      guidance: '请先解锁桌面会话后重试；锁屏状态下严禁静默执行门禁或降级豁免。',
    };
  }
  if (Number.isFinite(info.measuredRefreshHz) && info.measuredRefreshHz < HARD_60HZ_CRITERIA.minRefreshHz) {
    return {
      ok: false,
      reason: `60Hz 显示环境预检失败：实测稳态刷新率 ${info.measuredRefreshHz}Hz < ${HARD_60HZ_CRITERIA.minRefreshHz}Hz。`,
      guidance,
    };
  }
  if (Number.isFinite(info.steadyFrameMs) && info.steadyFrameMs > HARD_60HZ_CRITERIA.maxSteadyFrameMs) {
    return {
      ok: false,
      reason: `60Hz 显示环境预检失败：实测稳态帧间隔 ${info.steadyFrameMs}ms > ${HARD_60HZ_CRITERIA.maxSteadyFrameMs}ms（低于 55Hz）。`,
      guidance,
    };
  }
  if (session.IsRdp === true) {
    if (info.dwmFrameInterval !== 15) {
      return {
        ok: false,
        reason: `60Hz 显示环境预检失败：当前为远程桌面会话（${session.SessionName ?? 'RDP'}）且 DWMFRAMEINTERVAL=${info.dwmFrameInterval ?? '<unset>'}（须为 15 以解锁 60Hz 合成帧率）。`,
        guidance,
      };
    }
  } else {
    const refresh = Number(info.maxRefreshHz ?? 0);
    if (!(refresh >= HARD_60HZ_CRITERIA.minRefreshHz)) {
      return {
        ok: false,
        reason: `60Hz 显示环境预检失败：当前显示刷新率 ${refresh}Hz < ${HARD_60HZ_CRITERIA.minRefreshHz}Hz。`,
        guidance,
      };
    }
  }
  if (info.readyFor60Hz === false) {
    return {
      ok: false,
      reason: '60Hz 显示环境预检失败：ensure-60hz-display.ps1 报告 readyFor60Hz=false。',
      guidance,
    };
  }
  return {
    ok: true,
    mode: session.IsRdp === true ? 'rdp-60hz' : 'console-60hz',
    maxRefreshHz: Number(info.maxRefreshHz ?? 0),
    dwmFrameInterval: info.dwmFrameInterval ?? null,
    reason: '',
    guidance: '',
  };
}

/**
 * 60Hz 硬性滚轮响应与交互帧预算判定（gate-md-surfaces）：
 * - 稳态空闲帧 P95 超 18.5ms × multiplier → 判败（低于 55Hz 刷新环境，不再豁免）；
 * - 滚轮响应 P95 超 50ms × multiplier → 硬判败；
 * - 交互期帧耗时 P95 超 32ms × multiplier → 硬判败。
 * @param {{ responseP95?: number | null, frameP95?: number | null, idleFrameP95?: number | null, frameMultiplier?: number }} [input]
 */
export function wheelAndFrameBudgetProblems({ responseP95 = null, frameP95 = null, idleFrameP95 = null, frameMultiplier = 1 } = {}) {
  const reasons = [];
  const idleLimit = HARD_60HZ_CRITERIA.maxSteadyFrameMs * frameMultiplier;
  const wheelLimit = HARD_60HZ_CRITERIA.wheelResponseP95MaxMs * frameMultiplier;
  const frameLimit = HARD_60HZ_CRITERIA.frameP95MaxMs * frameMultiplier;
  if (!Number.isFinite(idleFrameP95)) {
    reasons.push('steady idle frame p95 was not measured');
  } else if (idleFrameP95 > idleLimit) {
    reasons.push(`steady idle frame p95 ${idleFrameP95.toFixed(1)}ms > ${idleLimit}ms (< ${HARD_60HZ_CRITERIA.minRefreshHz}Hz display)`);
  }
  if (!Number.isFinite(responseP95)) {
    reasons.push('wheel response p95 was not measured');
  } else if (responseP95 > wheelLimit) {
    reasons.push(`wheel response p95 ${Math.round(responseP95)}ms > ${wheelLimit}ms`);
  }
  if (!Number.isFinite(frameP95)) {
    reasons.push('interaction frame p95 was not measured');
  } else if (frameP95 > frameLimit) {
    reasons.push(`interaction frame p95 ${frameP95.toFixed(1)}ms > ${frameLimit}ms`);
  }
  return reasons;
}

/**
 * 60Hz 硬性即时渲染滚动帧预算判定（gate-ir-scroll）：
 * 废除 32Hz 只记录不否决豁免，>34ms 帧数超差、相对去表格基线 P95 超差、绝对帧 P95 超 32ms 均硬否决。
 * @param {{ full?: { over34: number, p95: number } | null, baseline?: { over34: number, p95: number } | null, frameMultiplier?: number }} [input]
 */
export function irScrollFrameProblems({ full = null, baseline = null, frameMultiplier = 1 } = {}) {
  const reasons = [];
  if (!full || !baseline) return ['scroll frame samples missing'];
  const frameTol = HARD_60HZ_CRITERIA.over34FrameTolerance;
  const p95RelTol = HARD_60HZ_CRITERIA.p95RelativeToleranceMs * frameMultiplier;
  const p95AbsBudget = HARD_60HZ_CRITERIA.frameP95MaxMs * frameMultiplier;
  if (full.over34 > baseline.over34 + frameTol) {
    reasons.push(`full over-budget frames ${full.over34} > baseline ${baseline.over34} + ${frameTol}`);
  }
  if (full.p95 > baseline.p95 + p95RelTol) {
    reasons.push(`full frame p95 ${full.p95.toFixed(1)}ms > baseline ${baseline.p95.toFixed(1)}ms + ${p95RelTol}ms`);
  }
  if (full.p95 > p95AbsBudget) {
    reasons.push(`full frame p95 ${full.p95.toFixed(1)}ms > hard 60Hz budget ${p95AbsBudget}ms`);
  }
  return reasons;
}
