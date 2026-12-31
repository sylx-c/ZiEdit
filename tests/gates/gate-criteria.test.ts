// @vitest-environment jsdom
// 原生门禁判据的离线回归（审查修复批次 E）：gate-criteria.mjs 里的纯函数、经 .toString() 注入页面的自包含探针，以及各门禁源码的契约。
// 各门禁脚本在模块顶层就启动应用，vitest 无法导入；能脱离 WebView2 验证的判据都收在 gate-criteria.mjs。
// 这里不以离线检查冒充原生门禁 PASS——真机结论仍以隔离构建上的门禁运行结果为准；本文件只保证判据本身不被改回永真 / 永假。
import { required } from '../required';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import zlib from 'node:zlib';
import {
  asciiJson, cfHtml, cfHtmlOffsetProblems, CLIPBOARD_CLEAR_PS, CLIPBOARD_RESTORE_PS, CLIPBOARD_SNAPSHOT_PS,
  decodePng, diffRgba, PIXEL_TOLERANCE, pixelToleranceProblems, blockLuminanceProblems,
  findCountIsPositive, findScrollProblems, pmFindLanded,
  imageRecordKey, imageRecordSettled, mergeImageRecord,
  pmAnchorAtPath, pmTopAnchorPath, POSITION_TOLERANCE,
  pmProbeBindingProblem, pmSettleFailures, probeHoldFailures, readPmProbeBinding,
  rectBoundingBox, SELECTION_PAINT, selectionPaintFailures, selectionRectsWithin,
  SETTLE_BUDGET, trackPmSettle, waitScrollStable,
  AX_GROWTH, axGrowthProblems, corpusFamily, firstInputProblems, INPUT_RESPONSE_MAX_MS,
  HARD_60HZ_CRITERIA, evaluate60HzDisplayPreflight, wheelAndFrameBudgetProblems, irScrollFrameProblems,
} from './gate-criteria.mjs';
import { ensure60HzDisplay } from './gate-lib.mjs';

// 与 tests/ac-018-native-gates.test.ts 同一约定：按仓库根的相对路径读门禁源码（vitest 从仓库根运行）。
// 不用 import.meta.url 拼：jsdom 环境下它解析出来的不是本文件的位置。
const gate = (name: string): string => readFileSync(`tests/gates/${name}`, 'utf8');
const rect = (top: number, bottom: number, left = 0, right = 800) => ({
  top, bottom, left, right, width: right - left, height: bottom - top, x: left, y: top,
} as DOMRect);
const setRect = (element: Element, value: DOMRect) => vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(value);
const globals = globalThis as Record<string, unknown>;

afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.replaceChildren();
  for (const name of ['__zieditTest', '__nav', '__ZIEDIT_PM_PERF_DATA__', '__ZIEDIT_PM_PERF_VIEW__', '__gatePmProbe', '__gatePmProbeView']) delete globals[name];
});

/** 页面侧函数靠 rAF 逐帧推进：这里把帧回调排进队列，由测试决定何时走一帧、时钟走到哪。 */
function frameClock() {
  let now = 0;
  const queue: Array<() => void> = [];
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => { queue.push(callback); return queue.length; });
  return {
    get queued() { return queue.length; },
    async step(ms = 33) { now += ms; for (const callback of queue.splice(0)) callback(); await Promise.resolve(); },
  };
}

// ── CF_HTML（poc-webview2-clipboard，G01-5）────────────────────────────────────────────────────────────────────
describe('CF_HTML 头的声明偏移', () => {
  const declared = (text: string, name: string) => Number(required(new RegExp(name + ':([0-9]+)').exec(text))[1]);

  it('四个声明偏移与实际字节位置一致，按声明切片正好是原片段（ASCII / 中文与 emoji / 空片段）', () => {
    for (const fragment of ['<b>POCBOLD</b> <i>italic</i>', '<b>PLAIN</b>', '<a href="x">链接 with 中文 and emoji \u{1F600}</a>', '']) {
      const bytes = Buffer.from(cfHtml(fragment), 'utf8'), text = bytes.toString('latin1');
      expect(cfHtmlOffsetProblems(bytes), fragment).toEqual([]);
      expect(bytes.subarray(declared(text, 'StartFragment'), declared(text, 'EndFragment')).toString('utf8'), fragment).toBe(fragment);
      expect(bytes.subarray(declared(text, 'StartHTML'), declared(text, 'EndHTML'))).toEqual(bytes.subarray(bytes.indexOf('<html>'), bytes.length));
    }
  });

  it('声明偏移被改坏一个字节就查得出来——写进剪贴板前的这道自检不会空过', () => {
    const bytes = Buffer.from(cfHtml('<b>x</b>'), 'utf8'), text = bytes.toString('latin1');
    const start = declared(text, 'StartFragment');
    const corrupted = Buffer.from(text.replace(`StartFragment:${String(start).padStart(10, '0')}`, `StartFragment:${String(start + 1).padStart(10, '0')}`), 'latin1');
    expect(cfHtmlOffsetProblems(corrupted)).toEqual([`StartFragment: declared ${start + 1}, actual ${start}`]);
  });

  it('旧写法（占位符宽 11/9/15/13、数值宽 10）的四个偏移一律偏大 8，会被这把尺子判出来', () => {
    // 修复前的 cfHtml 原样留作反面样本：单趟替换后头比模板短 8 字节，声明却按模板长度算。
    const oldCfHtml = (fragment: string) => {
      const header = 'Version:0.9\r\nStartHTML:{StartHTML}\r\nEndHTML:{EndHTML}\r\nStartFragment:{StartFragment}\r\nEndFragment:{EndFragment}\r\n';
      const pre = '<html><body>\r\n<!--StartFragment-->', post = '<!--EndFragment-->\r\n</body></html>';
      const bytes = (value: string) => Buffer.byteLength(value, 'utf8'), pad = (value: number) => String(value).padStart(10, '0');
      const startHtml = bytes(header), startFragment = startHtml + bytes(pre), endFragment = startFragment + bytes(fragment), endHtml = endFragment + bytes(post);
      return header.replace('{StartHTML}', pad(startHtml)).replace('{EndHTML}', pad(endHtml))
        .replace('{StartFragment}', pad(startFragment)).replace('{EndFragment}', pad(endFragment)) + pre + fragment + post;
    };
    const bytes = Buffer.from(oldCfHtml('<b>POCBOLD</b> <i>italic</i>'), 'utf8');
    expect(cfHtmlOffsetProblems(bytes)).toEqual([
      'StartHTML: declared 113, actual 105', 'EndHTML: declared 209, actual 201', 'StartFragment: declared 147, actual 139', 'EndFragment: declared 175, actual 167',
    ]);
  });
});

// ── 系统剪贴板快照 / 还原（poc-webview2-clipboard，G01-6）────────────────────────────────────────────────────
describe('系统剪贴板快照与还原脚本', () => {
  it('三段脚本经命令行传给 pwsh：不含双引号、纯 ASCII（命令行转义与代码页都不会弄坏它们）', () => {
    for (const script of [CLIPBOARD_SNAPSHOT_PS, CLIPBOARD_RESTORE_PS, CLIPBOARD_CLEAR_PS]) {
      expect(script).not.toContain('"');
      expect([...script].every(ch => ch.charCodeAt(0) <= 127)).toBe(true);
      expect(script).toContain('Add-Type -AssemblyName System.Windows.Forms');
    }
  });

  it('快照只读；还原把文本 / 文件列表 / 位图按快照写回并常驻，没有可还原的内容时清空，而不是把 POC 的内容留在剪贴板里', () => {
    expect(CLIPBOARD_SNAPSHOT_PS).not.toMatch(/SetDataObject|SetImage|SetText|::Clear\(/);
    expect(CLIPBOARD_SNAPSHOT_PS).toContain('ConvertTo-Json -Depth 3 -Compress -EscapeHandling EscapeNonAscii');
    expect(CLIPBOARD_RESTORE_PS).toContain('[Console]::In.ReadToEnd() | ConvertFrom-Json');
    for (const call of ['$d.SetText([string]$snap.text', '$d.SetFileDropList($list)', '$d.SetImage(']) expect(CLIPBOARD_RESTORE_PS).toContain(call);
    expect(CLIPBOARD_RESTORE_PS).toMatch(/if \(@\(\$d\.GetFormats\(\)\)\.Count -eq 0\) \{ \[System\.Windows\.Forms\.Clipboard\]::Clear\(\) \} else \{ \[System\.Windows\.Forms\.Clipboard\]::SetDataObject\(\$d, \$true\) \}/);
  });

  it('asciiJson 把非 ASCII 一律写成 \\u 转义：任何代码页下字节都一样，解析回来逐字符相等', () => {
    const value = { text: '中文 \u{1F600} "quoted" \\back\\slash\n\ttab', files: ['C:\\文件夹\\a b.txt'], image: null };
    const encoded = asciiJson(value);
    expect([...encoded].every(ch => ch.charCodeAt(0) <= 127)).toBe(true);
    expect(JSON.parse(encoded)).toEqual(value);
  });
});

// ── 图片记录合并（gate-md-images，G02-1）──────────────────────────────────────────────────────────────────────
describe('图片记录合并', () => {
  const missing = 'assets/missing.png';

  it('迟到的失败标记顶掉早先的「加载中」记录：缺失图走授权解析为空的路径，img 永远没有 src、complete 恒为 false', () => {
    const seen = new Map();
    mergeImageRecord(seen, { src: missing, complete: false, w: 0, loading: true, broken: false, status: '加载中…' });
    expect(imageRecordSettled(seen.get(missing))).toBe(false);
    mergeImageRecord(seen, { src: missing, complete: false, w: 0, loading: false, broken: true, status: '加载失败' });
    expect(seen.get(missing)).toMatchObject({ loading: false, broken: true, status: '加载失败' });
    expect(imageRecordSettled(seen.get(missing))).toBe(true);
  });

  it('旧合并条件按字符串 "1" 比较布尔字段、又认采集端已不产出的 box / placeholder：迟到的失败标记顶不掉加载中的记录', () => {
    // 修复前的 merge 原样留作反面样本
    const seen = new Map();
    const oldMerge = (i: Record<string, unknown>) => {
      const k = i.placeholder ? 'ph:' + i.placeholder : (String(i.src || '').replace(/\\/g, '/') || '(empty)');
      const old = seen.get(k) as Record<string, unknown> | undefined;
      if (!old || (i.w as number) > 0 || i.broken === '1' || i.box || (!(old.complete as boolean) && i.complete)) seen.set(k, i);
    };
    oldMerge({ src: missing, complete: false, w: 0, broken: false, status: '' });
    oldMerge({ src: missing, complete: false, w: 0, broken: true, status: '加载失败' });
    expect(seen.get(missing)).toMatchObject({ broken: false, status: '' });
  });

  it('已解码的记录不被节点重渲染时短暂回到加载态的记录顶掉；终态之间以后到的为准', () => {
    const seen = new Map(), src = 'assets/normal.png';
    mergeImageRecord(seen, { src, complete: true, w: 128, h: 128, loading: false, broken: false, status: '' });
    mergeImageRecord(seen, { src, complete: false, w: 0, h: 0, loading: true, broken: false, status: '加载中…' });
    expect(seen.get(imageRecordKey({ src }))).toMatchObject({ w: 128 });
    mergeImageRecord(seen, { src, complete: true, w: 0, h: 0, loading: false, broken: false, status: '加载失败' });
    expect(seen.get(src)).toMatchObject({ w: 0, complete: true });
    expect(imageRecordSettled({ loading: false, w: 0, complete: false, broken: false })).toBe(false);
  });
});

// ── 查找计数与落点（gate-md-navigation，G02-3）───────────────────────────────────────────────────────────────
describe('查找计数', () => {
  it('恰好是一个正数计数才算命中（zh-CN 与 en-US 的两种形态；en-US 单复数同为 matches）', () => {
    for (const text of ['第 1 / 240 处', '第240/240处', '共 240 处', '1 of 240', '240 of 240', '240 matches', '1 matches']) {
      expect(findCountIsPositive(text), text).toBe(true);
    }
    expect(findCountIsPositive(null)).toBe(false);
  });

  it('空串（宿主未计数）、未找到、错误文案、0 处、当前序号大于总数都不算命中', () => {
    for (const text of ['', '   ', '未找到', 'Not found', '共 0 处', '第 0 / 0 处', '第 5 / 3 处', '查找失败：括号不匹配', 'Search failed: unclosed (', '0 matches', '0 of 0']) {
      expect(findCountIsPositive(text), JSON.stringify(text)).toBe(false);
    }
  });

  it('旧判据「不以 0 开头」对空串、未找到、错误文案一律放行——2026-11-24 真机实录里 count 就是空串', () => {
    for (const text of ['', '未找到', '查找失败：x', 'Not found']) expect(!/^0/.test(text), JSON.stringify(text)).toBe(true);
  });
});

describe('查找落点', () => {
  function page(coords: { top: number; bottom: number; left: number; right: number }) {
    document.body.innerHTML = '<div class="md-pm-scroll"><div class="md-prose"></div></div><div class="md-pm-surface"><input class="tv-bar-input"><span class="fb-count"></span></div>';
    const scroller = required(document.querySelector('.md-pm-scroll')), prose = required(document.querySelector('.md-prose'));
    setRect(scroller, rect(100, 600));
    const input = required(document.querySelector<HTMLInputElement>('.tv-bar-input'));
    input.value = 'Heading';
    const parent = { type: { name: 'heading' }, textContent: 'Heading 1' };
    const view = {
      dom: prose,
      state: { selection: { from: 4, to: 11, $from: { parent } }, doc: { textBetween: () => 'Heading' } },
      coordsAtPos: () => coords,
    };
    globals.__zieditTest = { getMarkdownSurface: () => ({ kernel: { view }, headings: () => [{ text: 'Heading 1' }] }) };
    globals.__nav = { root: prose };
    return { scroller, view, input };
  }

  it('读回落点：选区文本、所在块、命中矩形是否在滚动容器可视区内、scrollTop', async () => {
    const { scroller } = page({ top: 124, bottom: 150, left: 180, right: 260 });
    scroller.scrollTop = 8;
    expect(await pmFindLanded()).toMatchObject({ value: 'Heading', scrollTop: 8, hitInView: true, selected: 'Heading', firstHeading: 'Heading 1', inFirstHeading: true, sameRoot: true });
    expect(findScrollProblems(await pmFindLanded(), 12180)).toEqual([]);
  });

  it('命中还在视口外、或页面根本没滚，都报出来；选区对应不到排版位置时返回 null 而不是猜', async () => {
    page({ top: -40, bottom: -14, left: 180, right: 260 });
    expect(await pmFindLanded()).toMatchObject({ hitInView: false });
    expect(findScrollProblems(await pmFindLanded(), 12180)).toEqual([expect.stringContaining('not inside the scroller viewport')]);

    const stuck = page({ top: 124, bottom: 150, left: 180, right: 260 });
    stuck.scroller.scrollTop = 12180;
    expect(findScrollProblems(await pmFindLanded(), 12180)).toEqual([expect.stringContaining('scrollTop did not move (12180 -> 12180)')]);

    const broken = page({ top: 124, bottom: 150, left: 180, right: 260 });
    broken.view.coordsAtPos = () => { throw new RangeError('position out of range'); };
    expect(await pmFindLanded()).toBeNull();
    expect(findScrollProblems(null, 12180)).toEqual(['find hit position unavailable']);
  });

  it('右缘越出滚动容器同样不算在面内', async () => {
    page({ top: 124, bottom: 150, left: 700, right: 830 });
    expect(await pmFindLanded()).toMatchObject({ hitInView: false });
  });
});

// ── 截图像素对照（gate-md-consistency，G02-m8）──────────────────────────────────────────────────────────────
describe('PNG 解码与像素差', () => {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const chunk = (type: string, body: Buffer) => {
    let crc = 0xffffffff;
    for (const byte of Buffer.concat([Buffer.from(type), body])) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
    const record = Buffer.alloc(12 + body.length);
    record.writeUInt32BE(body.length, 0); record.write(type, 4, 'latin1'); body.copy(record, 8); record.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + body.length);
    return record;
  };
  /** 按给定每行滤波类型编码一张 8 位真彩 PNG（行数据取自确定性伪随机序列，覆盖全部五种滤波）；channels 3 = RGB，4 = RGBA */
  function png(width: number, height: number, channels: 3 | 4, filters: number[]) {
    const raw = Buffer.alloc(height * width * channels);
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 73 + (i >> 3) * 41 + 17) & 255;
    const rows: Buffer[] = [];
    for (let y = 0; y < height; y++) {
      const row = Buffer.alloc(1 + width * channels); row[0] = filters[y % filters.length];
      for (let x = 0; x < width * channels; x++) {
        const a = x >= channels ? raw[y * width * channels + x - channels] : 0, b = y ? raw[(y - 1) * width * channels + x] : 0;
        const c = x >= channels && y ? raw[(y - 1) * width * channels + x - channels] : 0, f = row[0];
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        const predictor = f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : f === 4 ? (pa <= pb && pa <= pc ? a : pb <= pc ? b : c) : 0;
        row[1 + x] = (raw[y * width * channels + x] - predictor) & 255;
      }
      rows.push(row);
    }
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = channels === 3 ? 2 : 6;
    return { bytes: Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]), raw };
  }

  it('解码 Chromium 截图的两种形态（RGB / RGBA），五种行滤波全部还原正确，alpha 补 255', () => {
    for (const channels of [3, 4] as const) {
      const { bytes, raw } = png(19, 7, channels, [0, 1, 2, 3, 4]);
      const image = decodePng(bytes);
      expect([image.width, image.height]).toEqual([19, 7]);
      for (let i = 0; i < 19 * 7; i++) {
        expect([...image.data.subarray(i * 4, i * 4 + 3)]).toEqual([...raw.subarray(i * channels, i * channels + 3)]);
        expect(image.data[i * 4 + 3]).toBe(255);
      }
    }
  });

  it('不是 PNG、或位深 / 颜色类型 / 隔行不支持的形态直接抛错（fail-closed），不猜', () => {
    expect(() => decodePng(Buffer.from('not a png at all'))).toThrow('not a PNG');
    const { bytes } = png(4, 4, 4, [0]);
    for (const [offset, value, message] of [[24, 16, 'depth=16'], [25, 3, 'colorType=3'], [28, 1, 'interlace=1']] as const) {
      const copy = Buffer.from(bytes); copy[offset] = value;
      expect(() => decodePng(copy)).toThrow(message);
    }
  });

  it('像素差只数 RGB 通道不同的像素，给出最大单通道差与差异包围盒；可限定在选区包围盒内', () => {
    const image = (paint: (i: number) => [number, number, number]) => {
      const data = Buffer.alloc(6 * 5 * 4);
      for (let i = 0; i < 30; i++) data.set([...paint(i), 255], i * 4);
      return { width: 6, height: 5, data };
    };
    const plain = image(() => [250, 250, 250]);
    const touched = image(i => i === 2 * 6 + 3 ? [250, 250, 247] : i === 4 * 6 + 1 ? [200, 200, 200] : [250, 250, 250]);
    expect(diffRgba(plain, plain)).toMatchObject({ changed: 0, strong: 0, maxChannelDelta: 0, bbox: null });
    const diff = diffRgba(plain, touched);
    expect(diff).toMatchObject({ changed: 2, maxChannelDelta: 50, bbox: { left: 1, top: 2, right: 4, bottom: 5 } });
    // strongDelta 以下的小变化不算「明显」：圆角残差（通道差 3）不算，文字边缘（50）才算
    expect(diffRgba(plain, touched, { strongDelta: 16 })).toMatchObject({ changed: 2, strong: 1 });
    // 只看 (0,3)–(3,5) 这一块：第 2 行的那个像素不计
    expect(diffRgba(plain, touched, { region: { left: 0, top: 3, right: 3, bottom: 5 } })).toMatchObject({ changed: 1, maxChannelDelta: 50, pixels: 3 * 2 });
    expect(() => diffRgba(plain, { ...plain, width: 7 })).toThrow('dimensions differ');
  });
});

describe('一致性门的像素容差', () => {
  const frame = (width: number, height: number) => ({ width, height, data: Buffer.alloc(width * height * 4, 250) });
  const mark = (image: ReturnType<typeof frame>, x: number, y: number, delta: number) => { image.data.set([250 - delta, 250 - delta, 250 - delta, 255], (y * image.width + x) * 4); };

  it('数值是 64 像素 / 单通道差 8，两条上限同时生效', () => {
    expect({ ...PIXEL_TOLERANCE }).toEqual({ maxChangedPixels: 64, maxChannelDelta: 8 });
    expect(PIXEL_TOLERANCE.maxChangedPixels).toBeGreaterThan(8);   // 实测残差上限（亮色 8 像素）
    expect(PIXEL_TOLERANCE.maxChannelDelta).toBeGreaterThan(3);    // 实测通道差上限
  });

  it('2026-11-24 冷矩阵实测的圆角残差（亮色 8 像素、暗色 4 像素、通道差 3）在容差内', () => {
    const preview = frame(1045, 684);
    for (const [x, y] of [[118, 658], [917, 658], [119, 659], [916, 659], [120, 660], [915, 660], [121, 661], [914, 661]]) mark(preview, x, y, 3);
    expect(pixelToleranceProblems(diffRgba(preview, frame(1045, 684)))).toEqual([]);
  });

  it('真实回归过不去：整块错位 / 缺块、着色缺失落在笔画上、漏掉一根光标——各自至少越过一条上限', () => {
    const base = frame(400, 300), regressions: Record<string, ReturnType<typeof frame>> = {};
    regressions['一整块文字边缘偏移'] = frame(400, 300);
    for (let y = 100; y < 120; y++) for (let x = 40; x < 260; x++) if ((x + y) % 3) mark(regressions['一整块文字边缘偏移'], x, y, 120);
    regressions['一个词的着色缺失（通道差小）'] = frame(400, 300);
    for (let y = 100; y < 120; y++) for (let x = 40; x < 62; x++) mark(regressions['一个词的着色缺失（通道差小）'], x, y, 30);
    regressions['漏掉一根光标（像素少、通道差大）'] = frame(400, 300);
    for (let y = 100; y < 124; y++) mark(regressions['漏掉一根光标（像素少、通道差大）'], 100, y, 160);
    for (const [name, image] of Object.entries(regressions)) expect(pixelToleranceProblems(diffRgba(base, image)), name).not.toEqual([]);
  });
});

// ── 选区几何与可见着色（gate-md-selection，G02-2）───────────────────────────────────────────────────────────
describe('选区几何', () => {
  const clip = { left: 200, top: 100, right: 1000, bottom: 700 };

  it('各个 client rect 整体落在滚动容器与视口的交集内才算「在 PM 面内可见」；零宽矩形是选区边界的正常形态，不判负', () => {
    expect(selectionRectsWithin([{ left: 210, right: 400, top: 120, bottom: 146, width: 190, height: 26 }], clip)).toBe(true);
    // 零宽矩形（选区起点在行内元素前面时浏览器返回的第一个 rect）：left==right 且在 clip 内，判可见
    expect(selectionRectsWithin([{ left: 210, right: 210, top: 120, bottom: 146, width: 0, height: 26 }], clip)).toBe(true);
    // 旧判据只看宽高非零：滚出容器照样通过；现在左右上下任一侧越界都不行
    for (const r of [
      { left: 190, right: 400, top: 120, bottom: 146, width: 210, height: 26 },
      { left: 210, right: 1010, top: 120, bottom: 146, width: 800, height: 26 },
      { left: 210, right: 400, top: 90, bottom: 146, width: 190, height: 56 },
      { left: 210, right: 400, top: 650, bottom: 720, width: 190, height: 70 },
    ]) expect(selectionRectsWithin([r], clip)).toBe(false);
    // 零宽但越界（right 超出 clip）：仍判负
    expect(selectionRectsWithin([{ left: 1010, right: 1010, top: 120, bottom: 146, width: 0, height: 26 }], clip)).toBe(false);
    expect(selectionRectsWithin([], clip)).toBe(false);
    expect(selectionRectsWithin([{ left: 210, right: 400, top: 120, bottom: 146, width: 190, height: 26 }], null)).toBe(false);
  });

  it('包围盒外扩 1 像素吸收子像素取整', () => {
    // 期望值按同一算式写，避免浮点结果因运算次序差出末位
    const [left, top, right, bottom] = [210.4 - 1, 120.2 - 1, 400.6 + 1, 176 + 1];
    expect(rectBoundingBox([{ left: 210.4, right: 400.6, top: 120.2, bottom: 146.8, width: 190.2, height: 26.6 }, { left: 250, right: 300, top: 150, bottom: 176, width: 50, height: 26 }]))
      .toEqual({ left, top, right, bottom, width: right - left, height: bottom - top, area: (right - left) * (bottom - top) });
    expect(rectBoundingBox([])).toBeNull();
  });
});

describe('选区可见着色', () => {
  const area = 1000, boxHeight = 26;

  it('选区帧在包围盒内有足够多「明显变化」的像素、清空后回到基线，才算画出来过', () => {
    expect(selectionPaintFailures({ area, boxHeight, selected: { strong: 550 }, cleared: { strong: 0 } })).toEqual([]);
    expect(selectionPaintFailures({ area, boxHeight, selected: { strong: 250 }, cleared: { strong: 78 } })).toEqual([]); // 门槛值与光标预算的上界
  });

  it('完全没画高亮时通不过——旧判据是整窗任意位置变化 >20 像素，光标闪烁、状态栏、悬停样式都能替它凑数', () => {
    expect(21 > 20).toBe(true); // 旧判据
    expect(selectionPaintFailures({ area, boxHeight, selected: { strong: 21 }, cleared: { strong: 0 } }))
      .toEqual([expect.stringContaining('covers only 2.1% of its box (21 of 1000 pixels changed clearly)')]);
    expect(selectionPaintFailures({ area: 0, boxHeight, selected: { strong: 0 }, cleared: { strong: 0 } })).toEqual(['selection bounding box is empty']);
  });

  it('清空后与基线的差别只容得下一根光标：选区没清干净就报出来', () => {
    expect(selectionPaintFailures({ area, boxHeight, selected: { strong: 550 }, cleared: { strong: SELECTION_PAINT.caretWidthPx * boxHeight + 1 } }))
      .toEqual([expect.stringContaining('selection did not clear: 79 pixels still differ from the baseline (caret budget 78)')]);
    expect({ ...SELECTION_PAINT }).toEqual({ strongDelta: 16, minStrongFraction: 0.25, caretWidthPx: 3 });
  });
});

// ── PM 事务探针的有效性（native-gate-ac36 / gate-batch1-arrow，G01-4 / G03-2）──────────────────────────────
describe('PM 事务探针是否还绑在当前视图上', () => {
  it('探针缺失、generation 变了、EditorView 实例换了，都报出来；仍绑定时返回 null', () => {
    const viewA = {}, viewB = {};
    const kernel = { generation: 3, view: viewA };
    globals.__zieditTest = { getMarkdownSurface: () => ({ kernel }) };
    expect(pmProbeBindingProblem(readPmProbeBinding())).toContain('probe missing');
    globals.__ZIEDIT_PM_PERF_DATA__ = { segments: [], viewGeneration: 3 };
    globals.__ZIEDIT_PM_PERF_VIEW__ = viewA;
    expect(readPmProbeBinding()).toEqual({ present: true, sameGeneration: true, sameView: true, generation: 3, viewGeneration: 3 });
    expect(pmProbeBindingProblem(readPmProbeBinding())).toBeNull();
    // kernel.mount / unmount：换新 EditorView 并递增 generation
    kernel.generation = 4; kernel.view = viewB;
    expect(pmProbeBindingProblem(readPmProbeBinding())).toContain('view remounted, generation 3 -> 4');
    // generation 对得上、实例却换了：一样算脱钩
    kernel.generation = 3;
    expect(pmProbeBindingProblem(readPmProbeBinding())).toContain('detached from the current EditorView');
  });

  it('长按期间零事务、或 EditorView 中途被更换，都判这轮长按失败；探针对象在场不等于探针在工作', () => {
    expect(probeHoldFailures({ keyName: 'ArrowDown', segments: null, viewUnchanged: true })).toEqual([expect.stringContaining('recorded no transaction during hold')]);
    expect(probeHoldFailures({ keyName: 'ArrowDown', segments: { n: 0 }, viewUnchanged: true })).toHaveLength(1);
    expect(probeHoldFailures({ keyName: 'ArrowDown', segments: { n: 900 }, viewUnchanged: false })).toEqual([expect.stringContaining('PM EditorView was replaced during hold')]);
    expect(probeHoldFailures({ keyName: 'ArrowDown', segments: { n: 900 }, viewUnchanged: undefined })).toHaveLength(1);
    expect(probeHoldFailures({ keyName: 'ArrowDown', segments: { n: 900 }, viewUnchanged: true })).toEqual([]);
  });
});

// ── 保位容差与视觉锚（gate-scroll-position，G03-4）───────────────────────────────────────────────────────────
describe('保位容差', () => {
  it('恢复迁移前的口径：形态往返 1 行、切标签 1.5 行、视觉锚 4px', () => {
    expect({ ...POSITION_TOLERANCE }).toEqual({ modeTripLines: 1, tabReturnLines: 1.5, anchorPx: 4 });
    expect(POSITION_TOLERANCE.modeTripLines).toBeLessThan(2);      // 迁移时被放宽到 3 行
    expect(POSITION_TOLERANCE.tabReturnLines).toBeLessThan(2);
  });

  it('2026-11-24 真机实测（形态往返 0.57–0.58 行、切标签 0.11 行、重建 0.21 行）都在容差内', () => {
    expect(Math.abs(1532.12 - 1531.54) <= POSITION_TOLERANCE.modeTripLines).toBe(true);
    expect(Math.abs(1532.11 - 1531.54) <= POSITION_TOLERANCE.modeTripLines).toBe(true);
    expect(Math.abs(1532 - 1532.11) <= POSITION_TOLERANCE.tabReturnLines).toBe(true);
    expect(Math.abs(1019.01 - 1018.8) <= POSITION_TOLERANCE.tabReturnLines).toBe(true);
  });
});

describe('视口顶视觉锚', () => {
  function page() {
    document.body.innerHTML = '<div class="md-pm-scroll"><div class="md-prose"><p id="a">above</p><p id="b">top block</p><ul><li><p id="c">nested</p></li></ul><table><tbody><tr><td>cell</td></tr></tbody></table></div></div>';
    const scroller = required(document.querySelector('.md-pm-scroll'));
    setRect(scroller, rect(100, 700));
    setRect(required(document.querySelector('#a')), rect(50, 80));
    setRect(required(document.querySelector('#b')), rect(130, 160));
    setRect(required(document.querySelector('ul')), rect(130, 300));
    setRect(required(document.querySelector('#c')), rect(134, 160));
    setRect(required(document.querySelector('table')), rect(400, 470));
    return scroller;
  }

  it('取探测线下方第一个顶层块，不做命中测试——探测线落在块间距里也取得到锚', () => {
    const scroller = page();
    expect(pmTopAnchorPath(scroller, 24)).toEqual({ path: [1], text: 'top block', y: 30 });
  });

  it('顶层块不是正文元素时取它里面的第一个正文元素，路径逐层记到 .md-prose 下；销毁重建后按路径与文本找回', () => {
    const scroller = page();
    setRect(required(document.querySelector('#b')), rect(60, 90));
    const anchor = required(pmTopAnchorPath(scroller, 24));
    expect(anchor).toEqual({ path: [2, 0, 0], text: 'nested', y: 34 });
    expect(pmAnchorAtPath(scroller, anchor.path, anchor.text)).toEqual({ text: 'nested', y: 34 });
  });

  it('切回后找不到、或文本对不上（文档变了）都返回 null——由门禁判负，不空过', () => {
    const scroller = page();
    expect(pmAnchorAtPath(scroller, [1], 'top block')).toEqual({ text: 'top block', y: 30 });
    expect(pmAnchorAtPath(scroller, [1], 'a different paragraph')).toBeNull();
    expect(pmAnchorAtPath(scroller, [9], 'top block')).toBeNull();
    expect(pmAnchorAtPath(scroller, [1, 0], 'top block')).toBeNull();
    // 探测线以下已经没有块（都滚到了视口上方）
    setRect(required(document.querySelector('#a')), rect(50, 80));
    setRect(required(document.querySelector('#b')), rect(60, 90));
    required(document.querySelector('ul')).remove(); required(document.querySelector('table')).remove();
    expect(pmTopAnchorPath(scroller, 24)).toBeNull();
    scroller.replaceChildren();
    expect(pmTopAnchorPath(scroller, 24)).toBeNull();   // 没有 .md-prose
  });
});

// ── 停稳跟踪（gate-ir-settle，G03-3）──────────────────────────────────────────────────────────────────────────
describe('停稳跟踪', () => {
  function page() {
    document.body.innerHTML = '<div class="md-pm-scroll"><div class="md-prose"><p id="a">above</p><p id="b">top block</p><div class="md-render-node"><div class="md-render-preview"></div></div><table><tbody><tr><td>cell</td></tr></tbody></table><p id="tail">tail</p></div></div>';
    const scroller = required(document.querySelector('.md-pm-scroll'));
    const geometry = {
      a: rect(50, 80), b: rect(130, 160), math: rect(200, 300), table: rect(350, 450), tail: rect(2000, 2030),
    };
    setRect(scroller, rect(100, 700));
    setRect(required(document.querySelector('#a')), geometry.a);
    setRect(required(document.querySelector('#b')), geometry.b);
    setRect(required(document.querySelector('.md-render-node')), geometry.math);
    setRect(required(document.querySelector('table')), geometry.table);
    setRect(required(document.querySelector('#tail')), geometry.tail);
    return { scroller, geometry };
  }

  it('锚点按几何取：视口顶附近的正文块、此刻在视口内的公式与表格；停稳不动就没有位移', async () => {
    const { scroller } = page(), clock = frameClock();
    const tracking = trackPmSettle(scroller, 24, 100);
    while (clock.queued) await clock.step();
    const track = await tracking;
    expect(track.anchors.map((anchor: { name: string }) => anchor.name)).toEqual(['top', 'math', 'table']);
    expect(track.anchors.every((anchor: { maxDrift: number; lost: boolean }) => anchor.maxDrift === 0 && !anchor.lost)).toBe(true);
    expect(track.frames).toBe(4);                        // 0→33→66→99→132：时钟过 100ms 后收尾
    expect(track).not.toHaveProperty('anchors[0].el');   // 返回值只含可序列化数据
    expect(pmSettleFailures(track)).toEqual([]);
  });

  it('成图后高度变化带动下方内容、或节点被卸载，都被记下来并判失败', async () => {
    const { scroller, geometry } = page(), clock = frameClock();
    const tracking = trackPmSettle(scroller, 24, 100);
    await clock.step();                                                    // 第 1 帧：取基线
    setRect(required(document.querySelector('table')), rect(geometry.table.top + 12, geometry.table.bottom + 12));
    required(document.querySelector('.md-render-node')).remove();                  // NodeView 被重建（卸载了被跟踪的那个节点）
    while (clock.queued) await clock.step();
    const track = await tracking;
    expect(track.anchors.find((anchor: { name: string }) => anchor.name === 'table')).toMatchObject({ maxDrift: 12, lost: false });
    expect(track.anchors.find((anchor: { name: string }) => anchor.name === 'math')).toMatchObject({ maxDrift: 0, lost: true });
    expect(pmSettleFailures(track)).toEqual(['math anchor unmounted (<div> "")', 'table anchor drifted 12.0px > 4px (<table> "cell")']);
  });

  it('视口外的公式与表格不会被跟踪——调用方须另行保证覆盖；一个锚点都取不到也算失败', async () => {
    const { scroller, geometry } = page(), clock = frameClock();
    setRect(required(document.querySelector('.md-render-node')), rect(geometry.math.top + 5000, geometry.math.bottom + 5000));
    setRect(required(document.querySelector('table')), rect(geometry.table.top + 5000, geometry.table.bottom + 5000));
    const tracking = trackPmSettle(scroller, 24, 100);
    while (clock.queued) await clock.step();
    const track = await tracking;
    expect(track.anchors.map((anchor: { name: string }) => anchor.name)).toEqual(['top']);
    expect(pmSettleFailures(null)).toEqual(['no anchor could be tracked']);
    expect(pmSettleFailures({ anchors: [] })).toEqual(['no anchor could be tracked']);
    expect(SETTLE_BUDGET).toEqual({ maxDriftPx: 4, probeOffsetPx: 24 });
  });

  it('连续 3 帧 scrollTop 不变才算停稳；平滑滚动的余程没走完、或超过帧数上限，都不算', async () => {
    const { scroller } = page(), clock = frameClock();
    scroller.scrollTop = 500;
    const settled = waitScrollStable(120);
    scroller.scrollTop = 650; await clock.step();   // 第 1 帧：还在动
    scroller.scrollTop = 690; await clock.step();   // 第 2 帧：还在动
    scroller.scrollTop = 697; await clock.step();   // 第 3 帧：最后一笔，和上一帧不同，连续计数归零
    await clock.step();                             // 第 4 帧：不变 ①
    await clock.step();                             // 第 5 帧：不变 ②
    expect(clock.queued).toBe(1);                   // 还没判停稳，仍在等第 3 个不变帧
    await clock.step();                             // 第 6 帧：不变 ③
    expect(await settled).toEqual({ stable: true, frames: 6, scrollTop: 697 });

    frameClock();                                                          // 重新起一个时钟
    let top = 100;
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => top });
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => { top += 3; callback(); return 1; }); // 每帧都在动
    expect(await waitScrollStable(6)).toMatchObject({ stable: false, frames: 7 });
    required(document.querySelector('.md-pm-scroll')).remove();
    expect(await waitScrollStable(6)).toEqual({ stable: false, frames: 0, scrollTop: null });
  });
});

// ── 门禁源码契约 ─────────────────────────────────────────────────────────────────────────────────────────────
// 判据里无法离线执行的部分（真机才有的事实）退一步守住源码：不让它们被改回永真 / 永假，也不让保护性前置被删掉。
describe('门禁源码契约', () => {
  it('G01-3 CSV 检查不再拿 23 字节夹具的体积去比 10MiB 上限（恒真，守不住门槛）；名字仍带「CSV ≤10MiB」（ac-018 的源码契约）', () => {
    const source = gate('gate-release-behavior.mjs');
    const statement = /check\('CSV ≤10MiB[^;]*;/.exec(source)?.[0];
    expect(statement).toBeDefined();
    expect(statement).not.toMatch(/byteLength\(csvOriginal\)\s*<=/);
    expect(statement).toMatch(/csvSaved === csvExpected/);
  });

  it('G01-4 ac36 每次读探针前、以及轮末，都核对探针仍绑在当前 EditorView 上', () => {
    const source = gate('stress/native-gate-ac36.mjs');
    expect(source).toContain('globalThis.__ZIEDIT_PM_PERF_VIEW__ = view');
    expect(source).toMatch(/const readProbe = async \(\) => \{\s*await assertProbeBound\(\);/);
    expect(source).toMatch(/await readProbe\(\);\s*rec\.pmProbeBinding = await assertProbeBound\(\);/);
    expect(source).toContain('if (problem) throw new Error(problem)');
  });

  it('G03-2 batch1-arrow 长按后核对仍是同一个 EditorView，零事务 / 视图被换都进失败理由', () => {
    const source = gate('gate-batch1-arrow.mjs');
    expect(source).toContain('globalThis.__gatePmProbeView = v');
    expect(source).toMatch(/holdStart, viewUnchanged,/);
    expect(source).toMatch(/\$\{PM_VIEW_EXPR\} === globalThis\.__gatePmProbeView/);
    expect(source).toContain('reasons.push(...probeHoldFailures(h))');
  });

  it('G02-1 gate-md-images 的合并与「缺失图已到终态」走 gate-criteria，不再按旧采集格式比较', () => {
    const source = gate('gate-md-images.mjs');
    expect(source).toContain('mergeImageRecord(seen, record)');
    expect(source).toMatch(/return EXPECT\.every\(e => loaded\.has\(norm\(e\)\)\) && !!missing && imageRecordSettled\(missing\);/);
    for (const residue of ["i.broken === '1'", 'i.placeholder', 'i.box']) expect(source).not.toContain(residue);
  });

  it('G02-2 gate-md-selection 的像素对照限定在选区包围盒内、基线是同焦点的未选帧、另有清空后对照；「面内」查包含关系', () => {
    const source = gate('gate-md-selection.mjs');
    expect(source).toMatch(/diffRgba\(decodePng\(frame\.bytes\),decodePng\(focused\.bytes\),\{region:box,strongDelta:SELECTION_PAINT\.strongDelta\}\)/);
    expect(source).toMatch(/selectionRectsWithin\(selected\.rects,selected\.clip\)&&paint\.length===0/);
    expect(source).toMatch(/await collapseAt\(cdp,start\);const cleared=await capture/);
    expect(source).toMatch(/clip=sr\?\{left:Math\.max\(0,sr\.left\),top:Math\.max\(0,sr\.top\),right:Math\.min\(innerWidth,sr\.right\),bottom:Math\.min\(innerHeight,sr\.bottom\)\}/);
    expect(source).not.toMatch(/changed\s*>\s*20/);
  });

  it('G02-3 / G02-5 gate-md-navigation：查找计数正向匹配、查找前挪离文首并断言滚到命中处、revision 不再被豁免', () => {
    const source = gate('gate-md-navigation.mjs');
    expect(source).not.toContain('!/^0/.test(');
    expect(source).toMatch(/check\('PM 面原位查找且不重建文档 DOM', landed\?\.value === 'Heading' && landed\.sameRoot && findCountIsPositive\(count\)/);
    expect(source).toMatch(/const scrollTopBeforeFind = await cdp\.evaluate\([^\n]*\(sc\.scrollHeight - sc\.clientHeight\) \* 0\.6/);
    expect(source).toMatch(/check\('PM 面查找命中后滚到命中处', findScrollProblems\(landed, scrollTopBeforeFind\)\.length === 0/);
    expect(source).toContain('revision:surface.kernel.revision };');
    expect(source).toMatch(/revision:surface\?\.kernel\?\.revision === before\.revision, editable:/);
    expect(source).toMatch(/every\(\(\[key,value\]\) => key === 'editable' \|\| value === true\)/);
  });

  it('G02-4 gate-md-navigation 的默认语料带标题（repeated-6001.md 一个标题都没有，无参运行必在首项失败）', () => {
    const line = required(gate('gate-md-navigation.mjs').split('\n').find(text => text.startsWith('const corpus =')));
    expect(line).toContain("'navigation-headings.md'");
    expect(line).not.toContain('repeated-6001.md');
  });

  it('G02-6 gate-md-early-input 不再导入已无调用的 clickXY；其余导入都在正文里有调用', () => {
    const source = gate('gate-md-early-input.mjs');
    const imported = required(required(/import \{([^}]*)\} from '\.\/gate-lib\.mjs';/.exec(source))[1]).split(',').map(name => name.trim());
    expect(imported).not.toContain('clickXY');
    expect(source).not.toMatch(/\bclickXY\(/);
    const body = source.replace(/^import .*$/gm, ''); // 只看导入以外的正文：导入行本身必然含这些名字
    for (const name of imported) expect(body, name).toMatch(new RegExp(`\\b${name}\\b`));
  });

  it('G02-7 没有任何门禁再引用不存在的 data-render-pending', () => {
    for (const name of ['gate-md-surfaces.mjs', 'gate-md-early-input.mjs', 'gate-ir-settle.mjs', 'gate-walk-f.mjs', 'gate-ir-scroll.mjs']) {
      expect(gate(name), name).not.toContain('render-pending');
    }
  });

  it('G02-8 gate-md-window 每个夹具同时隔离 WebView 与应用配置根，不恢复上一项门禁留下的快照', () => {
    const source = gate('gate-md-window.mjs');
    expect(source).toMatch(/WEBVIEW2_USER_DATA_FOLDER: profile, ZIEDIT_GATE_CONFIG_ROOT: profile \+ '-config'/);
    const scroll = gate('gate-scroll-position.mjs');
    expect(scroll.match(/ZIEDIT_GATE_CONFIG_ROOT:\s*webviewDir \+ '-config'/g) ?? []).toHaveLength(2);
  });

  it('G03-3 gate-ir-settle：遮罩关不掉即败；先等渲染交付、再等滚动停稳、才开始跟踪；公式与表格必须进跟踪窗', () => {
    const source = gate('gate-ir-settle.mjs');
    expect(source).toMatch(/if\(!\(await dismissOverlay\(cdp\)\)\)throw new Error\(/);
    const order = ['await waitFor(cdp,RENDERS_SETTLED,RENDER_WAIT_MS)', 'waitScrollStable.toString()', 'trackPmSettle.toString()'].map(token => source.indexOf(token));
    expect(order.every(index => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((x, y) => x - y));
    expect(source).toContain("for(const name of ['math','table'])if(nodeViews&&!tracked.includes(name))reasons.push(");
    expect(source).toMatch(/if\(!renderSettled\)reasons\.push\(/);
    expect(source).not.toMatch(/data-render-state="pending"/);
    expect(source).not.toMatch(/elementFromPoint\(/);
  });

  it('G03-4 gate-scroll-position 用恢复后的容差；视觉锚取不到或切回后找不回都判负；标题边距专项在', () => {
    const source = gate('gate-scroll-position.mjs');
    expect(source).toMatch(/drift<=POSITION_TOLERANCE\.modeTripLines/);
    expect(source).toMatch(/check\('B 切标签回来（渲染预览）',!!visualAfter&&Math\.abs\(b1\.line-b0\.line\)<=POSITION_TOLERANCE\.tabReturnLines\s*&&Math\.abs\(visualAfter\.y-visualBefore\.y\)<=POSITION_TOLERANCE\.anchorPx/);
    expect(source).toMatch(/check\('B 标题边距切标签保位',before!=null&&after!=null&&Math\.abs\(after-before\)<=POSITION_TOLERANCE\.anchorPx/);
    expect(source).toMatch(/<=POSITION_TOLERANCE\.tabReturnLines,\{destroyed/);
    for (const residue of ['drift<=3', '<=3&&(!visualBefore', '<=3&&destroyed']) expect(source).not.toContain(residue);
    // 视觉锚的基线取在整数行锚上（产品切标签回来就是按它还原的）：先把当前位置落到整数行锚，再采 b0——顺序不能反
    const anchor = source.indexOf('surface.scrollToSourceLine(Math.max(1, Math.round(line)))'), baseline = source.indexOf("const b0=await cdp.evaluate('window.__pos.top()')");
    expect(anchor).toBeGreaterThan(0);
    expect(anchor).toBeLessThan(baseline);
    expect(source.indexOf('!!visualAfter&&') ).toBeGreaterThan(baseline);
  });

  it('G02-m8 gate-md-consistency 用带容差的像素判据，并把实测残差写进结果', () => {
    const source = gate('gate-md-consistency.mjs');
    expect(source).toMatch(/for \(const problem of pixelToleranceProblems\(diff\)\) round\.failReasons\.push\(/);
    expect(source).toMatch(/changed: diff\.changed,\s*maxChannelDelta: diff\.maxChannelDelta, bbox: diff\.bbox, tolerance: PIXEL_TOLERANCE/);
    expect(source).not.toContain("round.failReasons.push('pixel-mismatch')");
  });
});

describe('第一笔输入的响应上限', () => {
  it('上限是 300ms；恰好 300ms 通过，超过即报出（取整后写进原因）', () => {
    expect(INPUT_RESPONSE_MAX_MS).toBe(300);
    expect(firstInputProblems(0)).toEqual([]);
    expect(firstInputProblems(112.4)).toEqual([]);
    expect(firstInputProblems(300)).toEqual([]);
    expect(firstInputProblems(300.4)).toEqual(['first input took 300ms > 300ms']);
    expect(firstInputProblems(55000)).toEqual(['first input took 55000ms > 300ms']);
  });

  it('取不到样本（null / NaN / 负数）同样判失败——没有量到第一笔不能当成通过', () => {
    for (const value of [null, undefined, NaN, -1, '120']) expect(firstInputProblems(value)).toEqual(['first input response was not measured']);
  });
});

describe('辅助树规模不随语料变大而增长', () => {
  const sample = (name: string, bytes: number, axNodes: number | null) => ({ name, bytes, axNodes });

  it('语料族取名字里的第一个连字符段', () => {
    expect(corpusFamily('plain-400k')).toBe('plain');
    expect(corpusFamily('dense-4m')).toBe('dense');
    expect(corpusFamily('over-4m-plus1')).toBe('over');
    expect(corpusFamily('metadata')).toBe('metadata');
    expect(corpusFamily(undefined)).toBe('');
  });

  it('整篇呈现的线性增长会被判出来：纯文本 400K 约 8 千节点、4M 约 8 万', () => {
    const problems = axGrowthProblems([sample('plain-100k', 100 * 1024, 2100), sample('plain-400k', 400 * 1024, 8174), sample('plain-4m', 4 * 1024 * 1024, 80000)]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^plain: accessibility tree grows with corpus size \(plain-100k 2100 nodes -> plain-4m 80000 nodes, allowed 3350\)$/);
  });

  it('与视口成正比时通过：大语料只在小语料的基础上小幅浮动', () => {
    expect(axGrowthProblems([sample('plain-100k', 100 * 1024, 610), sample('plain-1m', 1024 * 1024, 640), sample('plain-4m', 4 * 1024 * 1024, 655)])).toEqual([]);
  });

  it('上限是「最小者 × 1.5 + 200」，恰好等于不报、多一个节点就报', () => {
    expect(AX_GROWTH).toEqual({ ratio: 1.5, slack: 200, minByteRatio: 4 });
    expect(axGrowthProblems([sample('dense-500k', 500 * 1024, 600), sample('dense-4m', 4 * 1024 * 1024, 1100)])).toEqual([]);
    expect(axGrowthProblems([sample('dense-500k', 500 * 1024, 600), sample('dense-4m', 4 * 1024 * 1024, 1101)])).toHaveLength(1);
  });

  it('族内只有一份语料、或体量跨度不足 4 倍时不判（增长量不出来）；各族分别判，互不影响', () => {
    expect(axGrowthProblems([sample('single-table-400k', 423 * 1024, 58703)])).toEqual([]);
    expect(axGrowthProblems([sample('mixed-100k', 100 * 1024, 300), sample('mixed-300k', 300 * 1024, 24790)])).toEqual([]);
    expect(axGrowthProblems([sample('single-table-400k', 400 * 1024, 600), sample('single-table-4m', 4 * 1024 * 1024, 600), sample('plain-100k', 100 * 1024, 600), sample('plain-4m', 4 * 1024 * 1024, 90000)]))
      .toEqual(['plain: accessibility tree grows with corpus size (plain-100k 600 nodes -> plain-4m 90000 nodes, allowed 1100)']);
  });

  it('缺读数的样本如实报出，不会被同族其它样本替它通过', () => {
    expect(axGrowthProblems([sample('plain-100k', 100 * 1024, 600), sample('plain-4m', 4 * 1024 * 1024, null)]))
      .toEqual(['plain-4m: accessibility tree was not measured']);
  });
});

describe('gate-md-surfaces 的三项量具（2026-11-26）', () => {
  const source = gate('gate-md-surfaces.mjs');

  it('第一笔输入按 300ms 判，取的是去掉观察器那一笔之后的第一个响应；取不到同样判负', () => {
    expect(source).toContain('record.firstInputMs = record.responses[0] ?? null;');
    expect(source).toContain('record.failures.push(...firstInputProblems(record.firstInputMs));');
    expect(source.indexOf('record.responses = record.responses.slice(0, -1);')).toBeLessThan(source.indexOf('record.firstInputMs = record.responses[0]'));
    expect(source).toMatch(/inputResponseMaxMs: INPUT_RESPONSE_MAX_MS/);
  });

  it('辅助树在计时与主机负载采样之后才量：量具会打开辅助功能、读取本身占 CPU，不能影响响应读数', () => {
    const wheels = source.indexOf("await cdp.send('Input.dispatchMouseEvent', { type:'mouseWheel'"), load = source.indexOf('record.hostLoad = hostLoadSummary();');
    const ax = source.indexOf('record.ax = await measureAccessibilityTree(cdp);');
    expect(wheels).toBeGreaterThan(0);
    expect(load).toBeGreaterThan(wheels);
    expect(ax).toBeGreaterThan(load);
  });

  it('输入看门狗连上调试端口后启动、收尾停止；应用被它终止时失败原因带上说明', () => {
    expect(source).toMatch(/await cdp\.send\('Page\.enable'\);\s*\n\s*stopWatchdog = await startInputWatchdog\(cdp\);/);
    expect(source).toMatch(/finally \{ stopWatchdog\(\); cdp\?\.close\(\); await killChild\(child\); save\(\); \}/);
    const lib = gate('gate-lib.mjs');
    expect(lib).toMatch(/export const INPUT_WATCHDOG = Object\.freeze\(\{ limitMs: 10_000, intervalMs: 1_000 \}\);/);
    expect(lib).toMatch(/export const hostAbortReason = \(\) => hostAbort \? `主机保护已终止门禁应用：\$\{hostAbort\.reason\}`\s*\n\s*: inputWatchdogAbort \? `输入看门狗已终止门禁应用：\$\{inputWatchdogAbort\.reason\}` : null;/);
  });
});

it('主机检查在启动和首导航后各取一次独立进程树，仍限制整个隔离进程树并持续监控', () => {
  const lib = gate('gate-lib.mjs');
  const guard = lib.slice(lib.indexOf('async function enterHostGuard()'), lib.indexOf('export async function waitTargets'));
  const target = lib.slice(lib.indexOf('export async function waitTargets'), lib.indexOf('const FIRST_BOOT_TAB_TIMEOUT'));
  const sample = lib.slice(lib.indexOf('async function gateProcessTree'), lib.indexOf('async function gateProcessIds'));
  expect(guard).toMatch(/await acquireGateLock[\s\S]*minFreeMemoryMB[\s\S]*await gateProcessTree\(true\)/);
  expect(guard).toMatch(/abortFreeMemoryMB[\s\S]*await gateProcessTree\(\)[\s\S]*maxGateTreeMB[\s\S]*killProcesses\(tree.ids\)/);
  expect(target).toMatch(/await enterHostGuard\(\)[\s\S]*list.find[\s\S]*await gateProcessTree\(true\)[\s\S]*return page/);
  expect(sample.match(/run\('powershell'/g)).toHaveLength(1);
  expect(sample).toContain('ExecutablePath -eq');
  expect(sample).toContain('$p.ParentProcessId');
  expect(sample).toContain('GetProcessById($id).PriorityClass');
  expect(sample).toContain('$p.WorkingSetSize');
  expect(sample).toContain('if (lowerPriority) throw error');
});

// ── 60Hz 显示环境硬预检、硬帧率/滚轮预算与去特供门禁契约 ───────────────────────
describe('60Hz 显示环境硬预检与不静默踢断 RDP 守卫', () => {
  it('活跃 60Hz console 与已配置 DWMFRAMEINTERVAL=15 的 RDP 60Hz 会话直接放行，绝不调用 tscon', async () => {
    const consoleOk = {
      session: { SessionName: 'Console', SessionId: 1, State: 'Active', IsRdp: false, IsConsole: true, IsLocked: false },
      dwmFrameInterval: 15,
      maxRefreshHz: 60,
      readyFor60Hz: true,
    };
    expect(evaluate60HzDisplayPreflight(consoleOk)).toMatchObject({ ok: true, mode: 'console-60hz' });

    const rdp60Ok = {
      session: { SessionName: 'RDP-Tcp#1', SessionId: 2, State: 'Active', IsRdp: true, IsConsole: false, IsLocked: false },
      dwmFrameInterval: 15,
      maxRefreshHz: 60,
      readyFor60Hz: true,
    };
    expect(evaluate60HzDisplayPreflight(rdp60Ok)).toMatchObject({ ok: true, mode: 'rdp-60hz' });

    const switchFn = vi.fn();
    const res = await ensure60HzDisplay({ platform: 'win32', argv: [], env: {}, probeFn: async () => rdp60Ok, switchFn });
    expect(res.ok).toBe(true);
    expect(switchFn).not.toHaveBeenCalled();
  });

  it('锁屏会话、RDP 未设 DWMFRAMEINTERVAL=15 或刷新率 <55Hz 立即暂停报错，未经 --switch-console 确认严禁切换 console', async () => {
    const locked = {
      session: { SessionName: 'Console', SessionId: 1, State: 'Active', IsRdp: false, IsConsole: true, IsLocked: true },
      dwmFrameInterval: 15,
      maxRefreshHz: 60,
      readyFor60Hz: false,
    };
    expect(evaluate60HzDisplayPreflight(locked).ok).toBe(false);
    expect(evaluate60HzDisplayPreflight(locked).reason).toContain('锁屏');

    // 已断开的会话（query session 无会话名；没有输入桌面，脚本会同时报锁屏）同样拒绝，且指引应是"重新连接"而不是"解锁"
    const disconnected = {
      session: { SessionName: '', SessionId: 2, State: 'Disconnected', IsRdp: false, IsConsole: false, IsActive: false, IsLocked: true },
      dwmFrameInterval: 15,
      maxRefreshHz: 60,
      readyFor60Hz: false,
    };
    const disconnectedVerdict = evaluate60HzDisplayPreflight(disconnected);
    expect(disconnectedVerdict.ok).toBe(false);
    expect(disconnectedVerdict.reason).toContain('已断开');
    expect(disconnectedVerdict.guidance).not.toContain('解锁');
    // 诊断输出缺少会话信息：不得放行
    expect(evaluate60HzDisplayPreflight({ dwmFrameInterval: 15, maxRefreshHz: 60, readyFor60Hz: true }).ok).toBe(false);

    const rdp32 = {
      session: { SessionName: 'RDP-Tcp#2', SessionId: 3, State: 'Active', IsRdp: true, IsConsole: false, IsLocked: false },
      dwmFrameInterval: null,
      maxRefreshHz: 60,
      readyFor60Hz: false,
    };
    const rdpVerdict = evaluate60HzDisplayPreflight(rdp32);
    expect(rdpVerdict.ok).toBe(false);
    expect(rdpVerdict.guidance).toContain('ensure-60hz-display.ps1 -ApplyRdp60Hz');
    expect(rdpVerdict.guidance).toContain('--switch-console');

    const switchFn = vi.fn();
    await expect(
      ensure60HzDisplay({ platform: 'win32', argv: [], env: {}, probeFn: async () => rdp32, switchFn }),
    ).rejects.toThrow(/ensure-60hz-display\.ps1 -ApplyRdp60Hz/);
    expect(switchFn).not.toHaveBeenCalled();

    // 显式传入 --switch-console 时才调用 switchFn 切 console
    const afterSwitch = {
      session: { SessionName: 'Console', SessionId: 3, State: 'Active', IsRdp: false, IsConsole: true, IsLocked: false },
      dwmFrameInterval: 15,
      maxRefreshHz: 60,
      readyFor60Hz: true,
    };
    switchFn.mockResolvedValueOnce(afterSwitch);
    const switched = await ensure60HzDisplay({
      platform: 'win32',
      argv: ['--switch-console'],
      env: {},
      probeFn: async () => rdp32,
      switchFn,
    });
    expect(switchFn).toHaveBeenCalledTimes(1);
    expect(switched.ok).toBe(true);

    // 本地刷新率 < 55Hz 同样拒绝
    const lowHz = {
      session: { SessionName: 'Console', SessionId: 1, State: 'Active', IsRdp: false, IsConsole: true, IsLocked: false },
      dwmFrameInterval: 15,
      maxRefreshHz: 32,
      readyFor60Hz: false,
    };
    expect(evaluate60HzDisplayPreflight(lowHz).ok).toBe(false);
  });
});

describe('60Hz 硬性滚轮响应与帧预算否决（废除 32Hz 豁免）', () => {
  it('在 60Hz 预算内通过；注入 45ms 帧阻塞、超 50ms 滚轮响应或 33ms(32Hz) 空闲帧节律一律硬否决', () => {
    expect(HARD_60HZ_CRITERIA).toMatchObject({ minRefreshHz: 55, wheelResponseP95MaxMs: 50, frameP95MaxMs: 32 });
    expect(wheelAndFrameBudgetProblems({ responseP95: 28, frameP95: 16.7, idleFrameP95: 16.7 })).toEqual([]);
    // 45ms 帧阻塞 → 硬判败
    expect(wheelAndFrameBudgetProblems({ responseP95: 28, frameP95: 45, idleFrameP95: 16.7 })).toEqual([
      expect.stringContaining('interaction frame p95 45.0ms > 32ms'),
    ]);
    // 62ms 滚轮响应 → 硬判败
    expect(wheelAndFrameBudgetProblems({ responseP95: 62, frameP95: 18, idleFrameP95: 16.7 })).toEqual([
      expect.stringContaining('wheel response p95 62ms > 50ms'),
    ]);
    // 32Hz 空闲帧节律（33.3ms）→ 硬判败，不再豁免
    expect(wheelAndFrameBudgetProblems({ responseP95: 40, frameP95: 20, idleFrameP95: 33.3 })).toEqual([
      expect.stringContaining('< 55Hz display'),
    ]);
  });

  it('gate-ir-scroll 帧预算与超限帧数恢复硬否决，不再只记录不否决', () => {
    expect(irScrollFrameProblems({ full: { over34: 1, p95: 18 }, baseline: { over34: 0, p95: 17 } })).toEqual([]);
    expect(irScrollFrameProblems({ full: { over34: 5, p95: 45 }, baseline: { over34: 0, p95: 17 } })).toHaveLength(3);
    const irScrollSrc = gate('gate-ir-scroll.mjs');
    expect(irScrollSrc).toContain("policy: 'hard-60hz-gating'");
    expect(irScrollSrc).toContain('irScrollFrameProblems(');
    expect(irScrollSrc).not.toContain('record-only-on-fixed-32Hz');

    const surfacesSrc = gate('gate-md-surfaces.mjs');
    expect(surfacesSrc).toContain('wheelAndFrameBudgetProblems(');
    expect(surfacesSrc).not.toContain('记录项：32Hz 验收环境');
  });

  it('prepare-gate-build.mjs 零源码篡改且零反节流特供浏览器开关，gate-remote-images.mjs 覆盖三按钮与双语兼容', () => {
    const prep = gate('prepare-gate-build.mjs');
    expect(prep).not.toContain('--disable-backgrounding-occluded-windows');
    expect(prep).not.toContain('--disable-renderer-backgrounding');
    expect(prep).not.toContain('--disable-background-timer-throttling');
    expect(prep).not.toContain('CalculateNativeWinOcclusion');
    expect(prep).not.toMatch(/writeFileIfChanged\((lib|pathsRs|zassetRs)\b/);
    expect(prep).toContain('sourceTampered: false');

    const remote = gate('gate-remote-images.mjs');
    expect(remote).toContain('继续阻止|Keep blocked');
    expect(remote).toContain('仅本次打开|This session only');
    expect(remote).toContain('始终允许|Always allow');
    expect(remote).toContain('session-only-isolated-from-new-tab');
    expect(remote).toContain('session-only-cleared-after-tab-close');
  });
});

describe('含表格语料的亚像素容差（窗口开关像素一致性）', () => {
  const image = (width: number, height: number, value: (x: number, y: number) => number) => {
    const pixels = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) { const v = value(x, y), i = (y * width + x) * 4; pixels[i] = v; pixels[i + 1] = v; pixels[i + 2] = v; pixels[i + 3] = 255; }
    return { width, height, data: pixels };
  };
  const edge = (width: number, height: number, at: number) => image(width, height, x => (x < at ? 30 : 230));

  it('逐像素相同与 ≤1px 的横向位移放行，≥2px 位移与缺内容判负', () => {
    const same = edge(128, 64, 100);
    expect(blockLuminanceProblems(same, edge(128, 64, 100))).toMatchObject({ problems: [], blocksOver: 0 });
    const one = blockLuminanceProblems(same, edge(128, 64, 101));
    expect(one.problems).toEqual([]);
    expect(one.maxBlockDelta).toBeGreaterThan(20);
    const two = blockLuminanceProblems(same, edge(128, 64, 102));
    expect(two.problems.length).toBeGreaterThan(0);
    const missing = blockLuminanceProblems(image(128, 64, (x, y) => (x >= 16 && x < 80 && y >= 16 && y < 48 ? 30 : 230)), image(128, 64, () => 230));
    expect(missing.problems).toEqual(expect.arrayContaining([expect.stringMatching(/largest 8x8 block difference 200 > 32/)]));
  });
});
