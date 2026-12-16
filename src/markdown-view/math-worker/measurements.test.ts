// @vitest-environment jsdom
// 页面一侧的度量与宽度表（009 B 阶段 T022；contracts/math-worker-protocol.md §4）：
// 字号 / 栏宽 / 字体族变了就重量、版本递增；线程报缺的文字只量一次；没量过的环境才去量。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MeasurementTable, environmentSignature, textKey, type MathMetrics } from './measurements';

const metrics = (em: number, containerWidth: number): MathMetrics => ({ em, ex: em * 0.48, containerWidth, scale: 1, family: '' });

const created: MeasurementTable[] = [];
afterEach(() => { created.splice(0).forEach(table => { table.dispose(); }); });

function setup() {
  let signature = '13px|1280|serif';
  const getMetricsFor = vi.fn((_stage: HTMLElement, display: boolean): MathMetrics => metrics(13, display ? 800 : 1e6));
  // 主线程排一条 \text{文字}（变体套上文字命令）：返回的容器里有一个 <text>，边框盒宽（用户单位，1000 = 1em）按文字长度给
  const tex2svgPromise = vi.fn(async (source: string, _metrics: object) => {
    const text = source.slice(source.lastIndexOf('\\text{') + 6).replace(/\}+$/, '');
    const node = document.createElementNS('http://www.w3.org/2000/svg', 'text'); node.textContent = text;
    return { querySelector: () => node, remove() {} } as unknown as HTMLElement;
  });
  // 输出器的 measureTextNode：按节点文字给 em 宽（文字长度 × 0.5em）
  const measureTextNode = vi.fn((node: Element) => ({ w: (node.textContent ?? '').length * 0.5 }));
  const load = vi.fn(async () => ({ startup: { promise: Promise.resolve(), document: { outputJax: { measureTextNode } } }, getMetricsFor, tex2svgPromise }));
  const table = new MeasurementTable({ load, environment: () => signature });
  // 每个用例建的表都登记下来统一释放：残留的 resize 监听与样式观察者会串到后面的用例里
  created.push(table);
  return { table, getMetricsFor, tex2svgPromise, measureTextNode, load, setSignature: (next: string) => { signature = next; } };
}

describe('度量与宽度表', () => {
  it('排版环境的指纹：字号变量、窗口宽度、字体族', () => {
    expect(environmentSignature()).toContain(String(window.innerWidth));
    expect(environmentSignature()).toContain(getComputedStyle(document.body).fontFamily);
  });

  it('第一次 snapshot 量一次（行内、行间各一组），环境不变就不再量', async () => {
    const { table, getMetricsFor, load, setSignature } = setup();
    const first = await table.snapshot();
    expect(load).toHaveBeenCalledTimes(1);
    expect(getMetricsFor).toHaveBeenCalledTimes(2);
    expect(first).toMatchObject({ version: 1, inline: { em: 13, containerWidth: 1e6 }, display: { containerWidth: 800 } });
    expect(table.known()).not.toBeNull();
    const again = await table.snapshot();
    expect(getMetricsFor).toHaveBeenCalledTimes(2);
    expect(again.version).toBe(1);
    // 窗口宽度变了（行间公式按栏宽断行）：重量，版本递增
    setSignature('13px|1000|serif');
    const changed = await table.snapshot();
    expect(getMetricsFor).toHaveBeenCalledTimes(4);
    expect(changed.version).toBe(2);
    expect(table.metricsVersion).toBe(2);
  });

  it('线程报缺的文字：按真实字体量、记进表；同一条再报缺不重量、版本不动；新文字版本递增', async () => {
    const { table, tex2svgPromise, measureTextNode } = setup();
    await table.snapshot();
    const learned = await table.learn([{ text: '速度', variant: 'normal' }, { text: '😀', variant: 'normal' }]);
    expect(tex2svgPromise).toHaveBeenCalledTimes(2);
    expect(tex2svgPromise.mock.calls[0][0]).toBe('\\text{速度}');
    expect(measureTextNode).toHaveBeenCalledWith(expect.objectContaining({ textContent: '速度' }));
    // 度量跟着行间的那一组（字号 13、栏宽 800）
    expect(tex2svgPromise.mock.calls[0][1]).toMatchObject({ display: true, em: 13, containerWidth: 800 });
    expect(learned.texts).toEqual({ [textKey('速度', 'normal')]: 1, [textKey('😀', 'normal')]: 1 });
    const version = learned.version;
    const repeat = await table.learn([{ text: '速度', variant: 'normal' }]);
    expect(tex2svgPromise).toHaveBeenCalledTimes(2);
    expect(repeat.version).toBe(version);
    const more = await table.learn([{ text: '加速度', variant: 'normal' }]);
    expect(more.version).toBeGreaterThan(version);
    expect(more.texts[textKey('加速度', 'normal')]).toBe(1.5);
    // 一次度量 + 两次新文字：版本 3；客户端的缓存键按它区分
    expect(table.metricsVersion).toBe(3);
  });

  it('invalidate() 之后下一次 snapshot 重量', async () => {
    const { table, getMetricsFor } = setup();
    await table.snapshot();
    table.invalidate();
    await table.snapshot();
    expect(getMetricsFor).toHaveBeenCalledTimes(4);
    expect(table.metricsVersion).toBe(2);
  });

  it('按变体量文字：bold / italic 等变体排成对应字体再量（修前一律按 normal 体量，键里却记着变体）；没有对应文字命令的变体按 normal 量', async () => {
    const { table, tex2svgPromise, measureTextNode } = setup();
    table.dispose();
    await table.snapshot();
    const learned = await table.learn([{ text: '速度', variant: 'bold' }, { text: 'v', variant: 'italic' }, { text: 'w', variant: 'bold-italic' }, { text: 'x', variant: 'tex-math-italic' }]);
    expect(tex2svgPromise.mock.calls.map(call => call[0])).toEqual([
      '\\textbf{\\text{速度}}', '\\textit{\\text{v}}', '\\textbf{\\textit{\\text{w}}}', '\\text{x}',
    ]);
    // 量的是输出里的 <text> 节点（文字内容不带命令），各按自己的变体记进表
    expect(measureTextNode.mock.calls.map(call => call[0].textContent)).toEqual(['速度', 'v', 'w', 'x']);
    expect(learned.texts).toEqual({
      [textKey('速度', 'bold')]: 1, [textKey('v', 'italic')]: 0.5, [textKey('w', 'bold-italic')]: 0.5, [textKey('x', 'tex-math-italic')]: 0.5,
    });
  });

  it('环境指纹跟着环境变：窗口尺寸 / 根元素属性变化时刷新指纹并作废量测——命中缓存的公式不必等到下一条没缓存的才按新环境重量', async () => {
    const { table, getMetricsFor, setSignature } = setup();
    try {
      await table.snapshot();
      expect(table.signature()).toBe('13px|1280|serif');
      // 宿主改字号（环境函数读到的值变了）并来一次 resize：指纹随之改变，量测作废；修前指纹在首次量测后冻结
      setSignature('15px|1280|serif');
      window.dispatchEvent(new Event('resize'));
      expect(table.signature()).toBe('15px|1280|serif');
      expect(table.known()).toBeNull();
      await table.snapshot();
      expect(getMetricsFor).toHaveBeenCalledTimes(4);
      expect(table.metricsVersion).toBe(2);
      // 环境没变的通知：不重量、不动版本
      window.dispatchEvent(new Event('resize'));
      expect(table.known()).not.toBeNull();
      expect(table.metricsVersion).toBe(2);
      // 根元素属性变化（改字号变量 / 切主题）同样刷新：MutationObserver 的通知是微任务
      setSignature('15px|1280|sans-serif');
      document.documentElement.style.setProperty('--md-fs-pm', '15px');
      await new Promise<void>(resolve => queueMicrotask(() => resolve()));
      await new Promise<void>(resolve => queueMicrotask(() => resolve()));
      expect(table.signature()).toBe('15px|1280|sans-serif');
      expect(table.known()).toBeNull();
    } finally { table.dispose(); document.documentElement.style.removeProperty('--md-fs-pm'); }
  });
});
