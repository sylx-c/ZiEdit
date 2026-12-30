// @vitest-environment jsdom
// 全栈双语文案：用户可见文案不再硬编码在业务模块里、命名占位符中英对称、术语统一、
// 渲染错误码与后端哨兵都经词典映射成人话。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dict, humanizeBackendError, pptxLimitLabel, renderErrorText, setLang, tf } from '../src/common/i18n';
import { PDF_MATCH_LIMIT, PdfFindController, type PdfSearchState } from '../src/pdf-view/find';

const read = (rel: string): string => readFileSync(path.resolve(rel), 'utf8');

/** 契约点名的业务模块：这些文件里的字符串字面量不应再出现中文硬编码文案（词典在 i18n.ts）。 */
const HARDCODED_SCOPE = [
  'src/text-view/edit.ts', 'src/text-view/view.ts', 'src/shell/shell-menus.ts',
  'src/pdf-view/find.ts', 'src/pptx-view/view.ts', 'src/prose-view/view.ts',
  'src/markdown-view/mdformat.ts', 'src/markdown-view/pm/nodeviews/render.ts', 'src/markdown-view/render-service.ts',
  'src/markdown-view/math-worker/math-worker.ts', 'src/markdown-view/math-worker/math-worker-client.ts',
  'src/shell/action-registry.ts', 'src/shell/file-ops.ts',
];
/** 不是界面文案的中文字面量（逐条登记；新增必须写明用途）：
 *  - 排版 / 语法逻辑常量；
 *  - console.warn 的开发诊断日志（不进界面）；
 *  - copy(key, fallback) 的兜底原文（正常路径取词典，兜底与词条同文）。 */
const NON_UI_LITERALS: Record<string, string[]> = {
  'src/markdown-view/mdformat.ts': ['，', '。'],
  'src/text-view/edit.ts': ['缩略图语法高亮加载失败'],
  'src/text-view/view.ts': ['缩略图采样行读取失败', '语法高亮语言加载失败'],
  'src/prose-view/view.ts': ['正在载入文档…', '旧文档缩略图采样读取失败', '本文没有可识别的章节标题'],
};
/** 剥掉注释（保留字符串里的 //，例如网址）。 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}
/** 字符串字面量（单引号 / 双引号 / 模板，模板按行截断以免吞掉注释）。 */
function literals(source: string): string[] {
  const out: string[] = [];
  for (const match of source.matchAll(/'((?:\\.|[^'\\\n])*)'|"((?:\\.|[^"\\\n])*)"|`((?:\\.|[^`\\])*)`/g)) {
    out.push(match[1] ?? match[2] ?? match[3] ?? '');
  }
  return out;
}

afterEach(() => setLang('zh-CN'));

describe('用户可见文案全部走词典', () => {
  it.each(HARDCODED_SCOPE)('%s：剥离注释后没有中文硬编码字符串（非界面字面量除外）', rel => {
    const allowed = new Set(NON_UI_LITERALS[rel] ?? []);
    const hardcoded = literals(stripComments(read(rel))).filter(text => /[一-鿿]/.test(text) && !allowed.has(text));
    expect(hardcoded).toEqual([]);
  });

  it('求和提示不重复「已复制」；英文括号是半角', () => {
    expect(dict('zh-CN')['ed.sumDone']).toBe('求和 = {0}（已复制）');
    expect(dict('en-US')['ed.sumDone']).toBe('Sum = {0} (copied)');
    expect(read('src/text-view/edit.ts')).not.toContain("+ '（已复制）'");
  });

  it('悬停说明不再带内部规则编号', () => {
    for (const lang of ['zh-CN', 'en-US'] as const) {
      expect(dict(lang)['fb.scopeTip']).not.toMatch(/\d{3}\s*规则|rule\s*\d+/i);
      for (const value of Object.values(dict(lang))) expect(value, `${lang}: ${value}`).not.toMatch(/规则 \d+|rule \d+/i);
    }
  });

  it('幻灯片上限提示码全部有可读说明，括号跟随界面语言', () => {
    for (const code of ['PPTX_REL_IGNORED', 'PPTX_SLIDE_LIMIT:512', 'PPTX_MEDIA_LIMIT:16MiB', 'PPTX_BULLETS_LIMIT']) {
      setLang('zh-CN');
      expect(pptxLimitLabel(code)).toMatch(/[一-鿿]/);
      setLang('en-US');
      expect(pptxLimitLabel(code)).toMatch(/^[A-Za-z][^（）]* \([A-Z0-9a-z_:]+\)$/);
    }
  });
});

describe('术语与占位符', () => {
  const named = (s: string): string[] => [...s.matchAll(/\{([A-Za-z][A-Za-z0-9]*)\}/g)].map(m => m[1]!).sort();

  it('中英同一 key 的命名占位符（{n} / {title} …）一致', () => {
    const zh = dict('zh-CN'), en = dict('en-US');
    const bad = Object.keys(zh).filter(key => en[key] !== undefined && named(zh[key]!).join() !== named(en[key]!).join());
    expect(bad, `命名占位符不一致：${bad.join(', ')}`).toEqual([]);
  });

  it('「即时渲染」的英文名统一为 Instant Rendering（不再有 Live / 小写变体）', () => {
    const en = dict('en-US');
    expect(en['act.mdWysiwyg']).toBe('Instant Rendering');
    expect(en['tb.mdWysiwyg']).toBe('Instant');
    for (const [key, value] of Object.entries(en)) {
      // 小写变体与「Live」别名都不再出现（「Rendering Word document…」是动词，不在此列）
      expect(value, `${key}: ${value}`).not.toMatch(/\b[Ii]nstant rendering/);
      if (/live/i.test(value) && /render/i.test(value)) expect(value, `${key}: ${value}`).not.toMatch(/\blive\b/i);
    }
  });

  it('英文六大主菜单为 Title Case 单词', () => {
    for (const key of ['menu.fileF', 'menu.editF', 'menu.searchF', 'menu.viewF', 'menu.toolsF', 'menu.helpF']) {
      expect(dict('en-US')[key]).toMatch(/^[A-Z][a-z]+$/);
    }
  });
});

describe('渲染错误与后端哨兵经词典映射', () => {
  it('公式 / 图表错误码换成人话，渲染器给出的原因作为明细附在后面', () => {
    setLang('zh-CN');
    expect(renderErrorText('math', 'MATH_SYNTAX')).toBe('公式渲染失败：公式语法错误');
    expect(renderErrorText('math', 'MATH_SYNTAX: Misplaced &')).toBe('公式渲染失败：公式语法错误（Misplaced &）');
    expect(renderErrorText('math', 'MATH_WORKER_TIMEOUT: 12')).toBe('公式渲染失败：公式排版线程超时（12 条）');
    expect(renderErrorText('diagram', 'MERMAID_UNSUPPORTED')).toMatch(/^图表渲染失败：图表不支持/);
    setLang('en-US');
    expect(renderErrorText('math', 'MATH_PARSE_FAILED')).toBe('Formula render failed: The formula could not be parsed');
    expect(renderErrorText('math', 'MATH_SYNTAX: Misplaced &')).toBe('Formula render failed: Formula syntax error (Misplaced &)');
    expect(renderErrorText('diagram', 'MERMAID_UNSUPPORTED')).toMatch(/^Diagram render failed: Diagrams do not support/);
    // 渲染器自己的消息（Mermaid 的英文报错等）原样带前缀
    expect(renderErrorText('diagram', 'Parse error on line 2')).toBe('Diagram render failed: Parse error on line 2');
  });

  it('对比查找 / 明细的上限哨兵与无效正则有中英文说明，大写哨兵不露出', () => {
    for (const lang of ['zh-CN', 'en-US'] as const) {
      setLang(lang);
      for (const raw of ['CMP_SEARCH_LINE_LIMIT:1MiB', 'CMP_DETAIL_LINE_LIMIT:1MiB', 'CMP_SEARCH_NEEDLE', 'Regex error: unclosed group']) {
        const text = humanizeBackendError(raw);
        expect(text, `${lang}: ${raw}`).not.toMatch(/\b[A-Z]{3,}_[A-Z0-9_]+\b|Regex error/);
        expect(text, `${lang}: ${raw}`).not.toBe(raw);
      }
      expect(humanizeBackendError('CMP_SEARCH_LINE_LIMIT:1MiB')).toContain('1MiB');
      expect(humanizeBackendError('Regex error: unclosed group')).toContain('unclosed group');
    }
  });
});

describe('应用内帮助与实际交互一致', () => {
  it('Markdown：说明工具栏三态开关、状态栏模式格与 Ctrl+/ 三个入口；右键菜单不再提供形态切换', () => {
    const zh = dict('zh-CN')['help.b.md']!, en = dict('en-US')['help.b.md']!;
    for (const text of [zh, en]) {
      expect(text).toContain('Ctrl+/');
      expect(text).not.toMatch(/工具栏[^。]*切换源码|状态栏形态选择器|status-bar mode selector|toolbar or/);
      expect(text).not.toMatch(/右键菜单选择|右键「Markdown 模式」|or the editor context menu/);
    }
    expect(zh).toContain('「源码 | 预览 | 即时」');
    expect(zh).toContain('状态栏模式格');
    expect(zh).toContain('默认以渲染预览打开');
    expect(en).toContain('Source | Preview | Instant');
    expect(en).toContain('mode cell in the status bar');
    expect(en).toContain('open in rendered preview by default');
    expect(dict('zh-CN')['help.b.edit']).toContain('「编辑/只读」');
    expect(dict('en-US')['help.b.edit']).toContain('Edit/Read-only');
    expect(zh).toContain('可解释的 HTML');
    expect(en).toContain('Interpreted HTML');
  });

  it('对比与设置：提到左段「比较文件」按钮；设置说明只列仍在面板里的选项', () => {
    const zh = dict('zh-CN'), en = dict('en-US');
    expect(zh['help.b.compare']).toContain('工具栏左段的「比较文件」按钮');
    expect(zh['help.b.compare']).toContain('自动折行');
    expect(en['help.b.compare']).toContain('Compare Files button on the left of the toolbar');
    expect(en['help.b.compare']).toContain('cannot swap sides');
    // 标题栏布局 / 界面密度 / 表头深色 / Word 纸张 / 列标线列位这些低频开关不在设置面板出现
    for (const text of [zh['help.b.settings']!, en['help.b.settings']!]) {
      expect(text).not.toMatch(/标题栏布局|界面密度|深色表头|Word 纸张|列标线列位置|title bar layout|interface density|dark table headers|Word paper|column guide positions/);
    }
    expect(zh['help.b.edit']).toContain('「视图」菜单里的「列标尺」');
    expect(zh['help.b.edit']).toContain('「列标线」');
    expect(en['help.b.edit']).toContain('Column Ruler');
    expect(en['help.b.edit']).toContain('Column Guides');
    // 三连另存与列标记同理：入口只剩命令面板，参考线不再渲染
    expect(zh['help.b.save']).toContain('命令面板');
    expect(zh['help.b.save']).not.toContain('文件菜单「转换另存」');
    expect(en['help.b.save']).toContain('command palette');
    expect(en['help.b.save']).not.toContain('File → Convert and Save As');
    expect(zh['help.b.settings']).toContain('默认保存位置');
    // Ctrl+0 在全部视图统一恢复字号，即时渲染转普通段落迁至 Ctrl+Shift+0
    expect(zh['help.b.settings']).toMatch(/Ctrl\+0[^。]*恢复字号/);
    expect(zh['help.b.settings']).toContain('Ctrl+Shift+0');
    expect(en['help.b.settings']).toMatch(/Ctrl\+0[^.]*resets font size/);
    expect(en['help.b.settings']).toContain('Ctrl+Shift+0');
  });

  it('换行转换另存：目标行尾选项的括号跟随界面语言', () => {
    setLang('zh-CN');
    expect(tf('nlDialog.option', 'LF', '\\n')).toBe('LF（\\n）');
    setLang('en-US');
    expect(tf('nlDialog.option', 'LF', '\\n')).toBe('LF (\\n)');
  });

  it('界面词典里不再有生硬表述', () => {
    expect(dict('zh-CN')['pdf.encryptedNote']).not.toContain('旧文本提取器');
    expect(dict('zh-CN')['status.roHint']).toContain('另存');
    expect(dict('en-US')['status.roHint']).toContain('Save As');
  });

  it('便携文档搜索状态说明走词典（英文界面不再靠嗅探中文判定语言）', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const controller = new PdfFindController(host, {} as never, {} as never);
    const show = (patch: Partial<PdfSearchState>): void => (controller as unknown as { showState(state: PdfSearchState): void })
      .showState({ total: 0, counted: true, truncated: false, scanned: false, hasText: true, cancelled: false, ...patch });
    const status = host.querySelector<HTMLElement>('.pdf-find-status')!;
    const base: PdfSearchState = { total: 0, counted: true, truncated: false, scanned: false, hasText: true, cancelled: false };
    for (const lang of ['zh-CN', 'en-US'] as const) {
      setLang(lang);
      show({ ...base, scanned: true });
      expect([status.hidden, status.textContent], `${lang} scanned`).toEqual([false, dict(lang)['pdf.searchNoText']]);
      show({ ...base, truncated: true });
      expect([status.hidden, status.textContent], `${lang} truncated`).toEqual([false, tf('pdf.searchTruncated', PDF_MATCH_LIMIT)]);
      if (lang === 'en-US') expect(status.textContent).not.toMatch(/[一-鿿]/);
    }
    show({ ...base });
    expect(status.textContent).toBe('');
    controller.destroy();
    host.remove();
  });

  it('导出审查与附件清单在 zh-CN / en-US 下零硬编码异语种且零裸状态/严重级别码 (US3)', async () => {
    const { buildExportReview } = await import('../src/shell/export-review');
    const { openAssetInventoryDialog, openExportReviewDialog } = await import('../src/shell/workflow-dialogs');
    for (const lang of ['zh-CN', 'en-US'] as const) {
      setLang(lang);
      const review = buildExportReview({
        exportId: 'e1',
        revision: 1,
        source: '# H1\n\n### H3\n\n![missing](missing.png)\n\n[broken](#nope)\n',
        baseDir: '/docs',
        format: 'html',
        exists: () => false,
      });
      expect(review.issues.length).toBeGreaterThanOrEqual(3);
      for (const issue of review.issues) {
        if (lang === 'en-US') {
          expect(issue.message).not.toMatch(/[一-鿿]/);
        } else {
          expect(issue.message).toMatch(/[一-鿿]/);
        }
      }
      const dlg = openExportReviewDialog({
        source: '# H1\n\n### H3\n\n[broken](#nope)\n',
        baseDir: '/docs',
        revision: 1,
        format: 'html',
        onConfirm: () => void 0,
      });
      const text = dlg.textContent ?? '';
      expect(text).not.toMatch(/\[(blocking|degradable|notice)\]/);
      if (lang === 'en-US') expect(text).not.toMatch(/[一-鿿]/);
      dlg.close();

      const assetDlg = openAssetInventoryDialog({
        baseDir: '/docs',
        refs: [{
          id: 'a1', kind: 'image', originalSpelling: 'missing.png', target: 'missing.png',
          sourceRange: [0, 10], baseDir: '/docs', resolvedPath: '/docs/missing.png', state: 'missing',
        }],
        uniqueLocalPaths: [],
        totalBytes: 0,
        missing: [],
        remote: [],
        outsideBase: [],
      });
      const assetText = assetDlg.textContent ?? '';
      expect(assetText).not.toContain('[missing]');
      if (lang === 'en-US') expect(assetText).not.toMatch(/[一-鿿]/);
      else expect(assetText).toContain('[缺失]');
      assetDlg.close();
    }
    // 写回拦截词条中英文均不裸露 SEMANTIC_DRIFT / UNCHANGED_SPAN_MODIFIED
    for (const lang of ['zh-CN', 'en-US'] as const) {
      for (const key of ['wr.semanticDrift', 'wr.unchangedSpanModified']) {
        const val = dict(lang)[key] ?? '';
        expect(val.length).toBeGreaterThan(5);
        expect(val).not.toMatch(/SEMANTIC_DRIFT|UNCHANGED_SPAN_MODIFIED/);
      }
    }
  });
});
