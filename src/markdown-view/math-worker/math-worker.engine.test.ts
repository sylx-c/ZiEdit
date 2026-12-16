// @vitest-environment node
// 公式线程 × 随包公式引擎（真引擎，不替换 MathJax）：钉住整批语义在引擎上的实际结果——带 \label 的行间公式自动编号、
// 前向引用（引用先于被引公式）解析成编号、\tag 自定义编号、重复标签照旧报错、补量重放后依然如此。
// 只看协议接线的测试（math-worker-client.test.ts，假 MathJax）证明不了这些：假引擎按测试自己的理解登记标签，
// 而真引擎对 $$…$$ 不编号、这样的标签登记成问号——接线上看不出来。
import { afterEach, beforeAll, expect, it } from 'vitest';
import { MathWorkerClient, type MathItem, type MathResult, type MathWorkerOptions } from './math-worker-client';
import type { MeasurementTable, MetricsSnapshot } from './measurements';

/** 随包引擎的组件脚本原文：线程用 importScripts 同步加载，这里按它在请求里给出的随包路径同步求值同一份文件。 */
const scripts = {
  ...import.meta.glob('/public/renderers/mathjax/**/*.js', { query: '?raw', import: 'default', eager: true }),
  ...import.meta.glob('/public/renderers/font/**/*.js', { query: '?raw', import: 'default', eager: true }),
} as Record<string, string>;
/** 页面 → 线程、线程 → 页面 的桥：入口是 classic Worker，这里把它的全局两端接到客户端的假线程上（消息异步送达）。 */
let toWorker: (event: { data: unknown }) => void = () => {};
let toPage: (message: unknown) => void = () => {};
Object.assign(globalThis, {
  // biome-ignore lint/security/noGlobalEval: vmThreads 沙箱内按随包路径模拟 classic Worker 的全局脚本求值。
  importScripts: (url: string) => { globalThis.eval(scripts['/public' + url]); },
  postMessage: (message: unknown) => { setTimeout(() => toPage(message), 0); },
});

class BridgeWorker {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message: string }) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  posted: Array<Record<string, unknown>> = [];
  postMessage(message: Record<string, unknown>): void { this.posted.push(message); setTimeout(() => toWorker({ data: message }), 0); }
  terminate(): void {}
}

const snapshot = (version: number, texts: Record<string, number>): MetricsSnapshot => ({
  version, inline: { em: 16, ex: 8, containerWidth: 800, scale: 1, family: 'serif' }, display: { em: 16, ex: 8, containerWidth: 800, scale: 1, family: 'serif' }, texts,
});
/** 一套客户端 + 假线程；线程报缺的文字在重放前由 learn 补进宽度表。 */
function setup() {
  let version = 1;
  const widths: Record<string, number> = {};
  const measurements = {
    snapshot: async () => snapshot(version, widths),
    learn: async (requested: Array<{ text: string; variant: string }>) => { for (const { text, variant } of requested) widths[`${variant}\u0000${text}`] = 1; return snapshot(++version, widths); },
  } as unknown as MeasurementTable;
  const worker = new BridgeWorker();
  toPage = message => worker.onmessage?.({ data: message });
  const client = new MathWorkerClient({
    measurements, fallback: async () => { throw new Error('UNEXPECTED_FALLBACK'); }, sanitize: html => html, createWorker: () => worker as unknown as Worker,
  } as MathWorkerOptions);
  return { client, worker };
}

const item = (source: string, display = true): MathItem => ({ source, display });
/** 成图里的字形是路径：按 data-c（码点的十六进制）还原成文字，数学斜体字母折回普通字母。 */
const glyphs = (result: MathResult | undefined): string => result?.html
  ? [...result.html.matchAll(/data-c="([^"]*)"/g)].map(match => String.fromCodePoint(parseInt(match[1], 16))).join('').normalize('NFKD') : '';
const shown = (result: MathResult | undefined): string => result?.error ?? glyphs(result);
const render = async (sources: MathItem[]) => (await setup().client.render(sources)).map(shown);

beforeAll(async () => {
  // 线程入口不是模块（classic Worker），没有可静态导入的导出：求值它即启动
  const entry = './math-worker';
  await import(entry);
  toWorker = event => (globalThis.onmessage as ((event: unknown) => void) | null)?.(event);
}, 120000);
afterEach(() => { toPage = () => {}; });

it('前向引用解析成编号：带 \\label 的行间公式自动编号，AMS 环境接着连续编号，\\tag 用自定义编号', async () => {
  expect(await render([
    item('b \\eqref{eq:x} \\eqref{eq:u}'), item('a = 1'), item('x=1 \\label{eq:x}'),
    item('\\begin{align} u &= 1 \\label{eq:u} \\\\ v &= 2 \\end{align}'),
    item('\\begin{equation} y \\label{eq:y} \\end{equation}'), item('z \\tag{S.5} \\label{eq:z}'), item('w \\eqref{eq:z} \\eqref{eq:u}'),
  ])).toEqual(['b(1)(2)', 'a=1', 'x=1(1)', 'u=1v=2(2)(3)', 'y(4)', 'z(S.5)', 'w(S.5)(2)']);
}, 120000);

it('状态条目只随 reset 请求送出；引用跨请求块（每请求 8 条）同样解析', async () => {
  const { client, worker } = setup();
  const sources = [item('s \\eqref{eq:late}'), ...Array.from({ length: 8 }, (_, index) => item(`p_{${index}} = ${index}`)), item('t \\label{eq:late}')];
  const results = await client.render(sources);
  expect(results.map(shown)).toEqual(['s(1)', 'p0=0', 'p1=1', 'p2=2', 'p3=3', 'p4=4', 'p5=5', 'p6=6', 'p7=7', 't(1)']);
  expect(worker.posted[0]).toMatchObject({ reset: true, seeds: [item('t \\label{eq:late}')] });
  expect(worker.posted[1]).toMatchObject({ reset: false });
  expect(worker.posted[1]).not.toHaveProperty('seeds');
}, 120000);

it('重复标签照旧报在后一条上（同文的两条也只报后一条），引用指向第一条', async () => {
  const { client } = setup();
  const results = await client.render([item('a \\label{eq:d}'), item('b \\label{eq:d}'), item('c \\eqref{eq:d}'), item('q \\label{eq:s}'), item('q \\label{eq:s}'), item('r \\eqref{eq:s}')]);
  expect(results.map(shown)).toEqual(['a(1)', "MATH_SYNTAX: Label 'eq:d' multiply defined", 'c(1)', 'q(2)', "MATH_SYNTAX: Label 'eq:s' multiply defined", 'r(2)']);
}, 120000);

it('\\notag 的公式不编号，引用仍是空括号；行内公式的标签照旧不编号', async () => {
  expect(await render([item('a \\notag \\label{eq:n}'), item('b \\eqref{eq:n}')])).toEqual(['a', 'b()']);
  expect(await render([item('a \\label{eq:i}', false), item('b \\eqref{eq:i}')])).toEqual(['a', 'b(???)']);
}, 120000);

it('补量后从整批开头重放：复用预排的标签表，编号与引用不变', async () => {
  const { client, worker } = setup();
  const results = await client.render([item('b \\eqref{eq:x}'), item('a \\text{见}'), item('x=1 \\label{eq:x}')]);
  expect(results.map(shown)).toEqual(['b(1)', 'a', 'x=1(1)']);
  expect(worker.posted[1]).toMatchObject({ reset: true, skip: 1, seeds: [item('x=1 \\label{eq:x}')] });
}, 120000);
