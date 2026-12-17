// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { history, undo } from '@codemirror/commands';
import { editorMarkdown } from '../src/markdown-view/editor-language';
import { codeHighlight } from '../src/markdown-view/code-highlight';
import { codeLanguage, visibleCodeSource, visibleCodeTokens, type CodeToken } from '../src/markdown-view/code-tokens';
import { compositionChanged, compositionGuard } from '../src/common/composition';

/** 常用代码语言清单（旧 preview.ts 的 CODE_HINT_LANGS；随旧渲染管线退役，清单留在本用例作为「随包语法齐全」的锁定范围）。 */
const CODE_HINT_LANGS: string[] = [
  'javascript', 'typescript', 'python', 'rust', 'go', 'java', 'c', 'cpp', 'csharp',
  'json', 'yaml', 'xml', 'html', 'css', 'scss', 'less', 'sql', 'bash', 'shell',
  'powershell', 'kotlin', 'swift', 'ruby', 'php', 'lua', 'perl', 'r', 'markdown',
  'diff', 'makefile', 'dockerfile', 'ini', 'toml', 'latex', 'matlab', 'protobuf',
  'graphql', 'cmake', 'dart', 'elixir', 'clojure', 'haskell', 'fortran', 'tcl',
  'plaintext',
];

const workerSource = ts.transpileModule(readFileSync('src/markdown-view/code-worker.ts', 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext },
}).outputText;
const core = readFileSync('public/renderers/highlight/highlight.min.js', 'utf8');
const extras = readFileSync('public/renderers/highlight/third-languages.js', 'utf8');
const views: EditorView[] = [];
const workers: LocalWorker[] = [];
let delayed = false;

// 仅替代 jsdom 不具备的 Worker 传输，执行产品 Worker 与随包的真实语法库。
class LocalWorker {
  onmessage?: (event: { data: { id: number; tokens?: CodeToken[]; error?: string } }) => void;
  onerror?: () => void;
  stopped = false;
  requests: { id: number; language: string; source: string }[] = [];
  scope = vm.createContext({ console });
  constructor() {
    const scope = this.scope;
    scope.self = scope;
    scope.importScripts = (...urls: string[]) => {
      expect(urls).toEqual(['/renderers/highlight/highlight.min.js', '/renderers/highlight/third-languages.js']);
      vm.runInContext(core, scope); vm.runInContext(extras, scope);
    };
    scope.postMessage = (data: never) => this.onmessage?.({ data });
    vm.runInContext(workerSource, scope); workers.push(this);
  }
  postMessage(request: { id: number; language: string; source: string }) {
    this.requests.push(request);
    if (!delayed) setTimeout(() => { if (!this.stopped) this.reply(request); }, 0);
  }
  reply(request = this.requests[this.requests.length - 1]!) { this.scope.onmessage({ data: request }); }
  terminate() { this.stopped = true; }
}
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren(); workers.length = 0; delayed = false; vi.unstubAllGlobals();
});
function mount(source: string) {
  vi.stubGlobal('Worker', LocalWorker);
  const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: source,
    extensions: [editorMarkdown(), history(), compositionGuard(), codeHighlight([])] }) });
  views.push(view); return view;
}
async function colored(view: EditorView, text: string) {
  // Worker 结果回填走「postMessage → setTimeout(0) 派发 → 下一帧重扫」两跳，加上语法树在首帧才建好；
  // 共享 runner 上一次调度可能被拖到秒级，这里显式给足超时（默认 1s 会在慢机器上误杀），
  // 只放宽等待上限，判据（指定关键字被着色）不变
  await vi.waitFor(() => expect([...view.dom.querySelectorAll('.hljs-keyword')].some(el => el.textContent === text)).toBe(true), { timeout: 8000, interval: 50 });
}
const bash = 'if [ -n "$HOME" ]; then\n  echo "中文<&😀" # comment\nfi';

describe('007 代码语言选择与离线高亮', () => {
  it('超长代码只切出视口前后的源码，短代码仍取全文', () => {
    const parts = [{ from: 0, to: 80_000 }];
    const windowed = visibleCodeSource(parts, [{ from: 40_000, to: 40_200 }], (from, to) => 'x'.repeat(to - from));
    expect(windowed.coverFrom).toBe(28_000);
    expect(windowed.coverTo).toBe(52_200);
    expect(windowed.source.length).toBe(52_200 - 28_000);
    expect(windowed.segments).toEqual([{ from: 28_000, to: 52_200, offset: 0 }]);
    const whole = visibleCodeSource([{ from: 10, to: 40 }], [{ from: 12, to: 16 }], (from, to) => 'y'.repeat(to - from));
    expect(whole.source.length).toBe(30);
    expect(whole.segments).toEqual([{ from: 10, to: 40, offset: 0 }]);
  });
  it('长代码只读取视口附近的 token，正确裁切容器前缀及不连续视口', () => {
    const tokens = Array.from({ length: 100000 }, (_, i) => ({ from: i * 10, to: i * 10 + 5, classes: 'hljs-keyword' }));
    let reads = 0;
    const measured = new Proxy(tokens, { get: (array, key, receiver) => {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
      return Reflect.get(array, key, receiver);
    } });
    expect(visibleCodeTokens(measured, [{ from: 20, to: 1000020, offset: 0 }], [{ from: 999923, to: 999935 }]))
      .toEqual([{ from: 999923, to: 999925, classes: 'hljs-keyword' }, { from: 999930, to: 999935, classes: 'hljs-keyword' }]);
    expect(reads).toBeLessThan(64);
    expect(visibleCodeTokens([{ from: 1, to: 8, classes: 'hljs-string' }],
      [{ from: 3, to: 8, offset: 0 }, { from: 11, to: 16, offset: 5 }], [{ from: 5, to: 12 }, { from: 13, to: 14 }]))
      .toEqual([{ from: 5, to: 8, classes: 'hljs-string' }, { from: 11, to: 12, classes: 'hljs-string' },
        { from: 13, to: 14, classes: 'hljs-string' }]);
  });
  it('连接端口后直接向文档 Worker 交付真实高亮，保留现有编辑器请求协议', () => {
    const worker = new LocalWorker();
    const port = { onmessage: undefined as ((event: unknown) => void) | undefined, start: vi.fn(), postMessage: vi.fn() };
    worker.scope.onmessage({ data: { port } });
    expect(port.start).toHaveBeenCalledOnce();
    port.onmessage!({ data: { id: 9, language: 'javascript', source: 'const answer = "中文<&😀";' } });
    expect(port.postMessage).toHaveBeenCalledWith({ id: 9, tokens: [
      { from: 0, to: 5, classes: 'hljs-keyword' }, { from: 15, to: 23, classes: 'hljs-string' },
    ] });
  });
  it.each([
    ['javascript', 'const answer = 42;', 'const'],
    ['typescript', 'interface Answer { value: number }', 'interface'],
    ['python', 'def answer(): return 42', 'def'],
    ['rust', 'fn main() {}', 'fn'],
  ])('%s 通过共享编辑解析器和离线 Worker 着色', async (language, code, keyword) => {
    const source = '```' + language + '\n' + code + '\n```';
    const view = mount(source); await colored(view, keyword);
    expect(view.state.doc.toString()).toBe(source);
  });
  it('候选的45种语言均有随包语法；Shell别名统一，不借自动猜测语言', () => {
    const worker = new LocalWorker(); worker.scope.importScripts('/renderers/highlight/highlight.min.js', '/renderers/highlight/third-languages.js');
    for (const language of CODE_HINT_LANGS) expect(worker.scope.hljs.getLanguage(codeLanguage(language)), language).toBeTruthy();
    for (const language of ['sh', 'shell', 'zsh', 'BASH']) expect(codeLanguage(language)).toBe('bash');
  });
  it.each(['bash', 'sh', 'shell'])('%s保留源码及UTF-16范围，关键字/变量/字符串/注释真正着色', async language => {
    const source = '```' + language + '\n' + bash + '\n```';
    const view = mount(source); await colored(view, 'if');
    expect(view.dom.querySelector('.hljs-variable')?.textContent).toBe('$HOME');
    expect([...view.dom.querySelectorAll('.hljs-string')].some(el => el.textContent === '"中文<&😀"')).toBe(true);
    expect(view.dom.querySelector('.hljs-comment')?.textContent).toBe('# comment');
    expect(view.state.doc.toString()).toBe(source);
  });
  it.each(['> ', '  '])('容器前缀%s不计入高亮范围；空行与变量保持正确位置', async prefix => {
    const source = (prefix === '> ' ? '> ```bash' : '- ```bash') + '\n' + prefix + 'if true; then\n' + prefix + '\n' + prefix + 'echo "$HOME"\n' + prefix + 'fi\n' + prefix + '```';
    const view = mount(source); await colored(view, 'if');
    expect(view.dom.querySelector('.hljs-variable')?.textContent).toBe('$HOME');
    expect(view.dom.querySelector('.hljs-built_in')?.textContent).toBe('echo');
    expect(view.state.doc.toString()).toBe(source);
  });
  it('在途结果晚于源码替换只作用于相同内容，不使用旧坐标；撤销可重新着色', async () => {
    delayed = true;
    const initial = '```bash\n' + bash + '\n```';
    const view = mount(initial), worker = workers[0]!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: '```plaintext\nplain\n```' }, userEvent: 'input' });
    const highlighted = vi.spyOn(view, 'dispatch');
    worker.reply();
    // 等 Worker 结果通知真正派发给编辑器，再检查旧高亮已清除。
    await vi.waitFor(() => expect(highlighted).toHaveBeenCalled());
    highlighted.mockRestore();
    expect(view.dom.querySelector('.hljs-keyword')).toBeNull();
    undo(view); await colored(view, 'if');
    expect(view.state.doc.toString()).toBe(initial);
  });
  it('组合期间只映射原装饰，提交后更新；销毁终止Worker，迟到结果不回填', async () => {
    const view = mount('```bash\n' + bash + '\n```'); await colored(view, 'if');
    view.dispatch({ effects: compositionChanged.of(true) });
    const before = workers[0]!.requests.length;
    view.dispatch({ changes: { from: 8, insert: '新' }, userEvent: 'input.type.compose' });
    expect(workers[0]!.requests.length).toBe(before);
    view.dispatch({ effects: compositionChanged.of(false) });
    await vi.waitFor(() => expect(workers[0]!.requests.length).toBe(before + 1));
    const worker = workers[0]!; views.pop(); view.destroy();
    expect(worker.stopped).toBe(true); expect(() => worker.reply()).not.toThrow();
  });
  it('未知语言保持可编辑原文，恶意HTML只作为字符串高亮，不生成元素', async () => {
    const view = mount('```bash\necho "<img src=x onerror=alert(1)>"\n```');
    await vi.waitFor(() => expect(view.dom.querySelector('.hljs-string')?.textContent).toContain('<img'));
    expect(view.dom.querySelector('img')).toBeNull();
    view.dispatch({ changes: { from: 3, to: 7, insert: 'unknown-lang' } });
    await vi.waitFor(() => expect(view.dom.querySelector('.hljs-string')).toBeNull());
    expect(view.state.doc.toString()).toContain('<img src=x onerror=alert(1)>');
  });
});
