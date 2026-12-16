// @vitest-environment jsdom
// US4 T040/T041/T044：原文 HTML 白名单、raw 保真、XSS 零执行与远程图片 CSP/开关。
import { required } from './required';
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { parseMarkdown } from '../src/markdown-view/pm/markdown-parser';
import { serializeMarkdown } from '../src/markdown-view/pm/markdown-writer';
import { imageNodeViewPlugin } from '../src/markdown-view/pm/nodeviews/image';
import { markdownSchema } from '../src/markdown-view/pm/schema';
import { safeHtmlColorStyle } from '../src/markdown-view/pm/html-policy';
import { sanitizePastedHtml } from '../src/markdown-view/pm/clipboard';

const views: EditorView[] = [];
afterEach(() => { views.splice(0).forEach(view => { view.destroy(); }); document.body.replaceChildren(); });
function mount(source: string) {
  const host = document.createElement('div'); document.body.append(host);
  const view = new EditorView(host, { state: EditorState.create({ doc: parseMarkdown(source), schema: markdownSchema }) });
  views.push(view); return view;
}
function raw(doc: ReturnType<typeof parseMarkdown>): string[] {
  const result: string[] = [];
  doc.descendants(node => { if (node.type.name === 'raw_block' || node.type.name === 'raw_inline') result.push(node.textContent); });
  return result;
}

describe('source HTML policy', () => {
  it('maps safe inline semantics but never creates executable DOM', () => {
    const view = mount('Safe <u>u</u> <kbd>K</kbd> <span style="color:#a1b2c3">c</span>.');
    expect(view.dom.querySelector('u')?.textContent).toBe('u');
    // <kbd> 是独立的 keyboard 标记（键帽），不再渲染成行内代码
    expect(view.dom.querySelector('kbd')?.textContent).toBe('K');
    expect(view.dom.querySelector('code')).toBeNull();
    expect(view.dom.querySelector('span[data-md-color]')?.getAttribute('data-md-color')).toBe('#a1b2c3');
    expect(view.dom.querySelector('script,iframe,object,embed,[onerror],[onclick]')).toBeNull();
  });

  it('keeps dangerous and unknown source HTML as escaped raw, preserving every byte after serialization', () => {
    const source = '<script>window.__xss = 1</script>\n\n<div onclick="window.__xss = 2">unknown</div>\n\n<a href="javascript:alert(1)">bad</a>\n\n<!-- keep me -->';
    const doc = parseMarkdown(source);
    const view = mount(source);
    expect(raw(doc).join('\n')).toContain('<script>');
    expect(raw(doc).join('\n')).toContain('onclick');
    expect(raw(doc).join('\n')).toContain('javascript:');
    expect(raw(doc).join('\n')).toContain('<!-- keep me -->');
    expect(view.dom.querySelector('script,iframe,object,embed,[onclick],[onerror]')).toBeNull();
    expect(view.dom.textContent).toContain('<script>');
    expect(serializeMarkdown(doc)).toBe(source);
  });

  it('rejects CSS capabilities rather than allowing a style attribute through', () => {
    expect(safeHtmlColorStyle('color:#123456')).toBe('#123456');
    expect(safeHtmlColorStyle('color:rgb(1, 2, 3)')).toBe('rgb(1, 2, 3)');
    for (const style of ['color:red;position:fixed', 'color:var(--x)', 'background:url(https://x)', 'color:expression(alert(1))']) {
      expect(safeHtmlColorStyle(style)).toBeNull();
    }
    const doc = parseMarkdown('<span style="color:red;position:fixed">opaque</span>');
    expect(raw(doc)).toEqual(['<span style="color:red;position:fixed">opaque</span>']);
  });

  it('maps details, restricted alignment and image dimensions without forwarding arbitrary attributes', () => {
    const doc = parseMarkdown('<details open>\n<summary>Summary</summary>\nBody\n</details>\n\n<center>\nText\n</center>\n\n<img src="pic.png" width="120" height="80" style="width:120px" onerror="alert(1)">');
    const view = mount('<details open>\n<summary>Summary</summary>\nBody\n</details>\n\n<center>\nText\n</center>');
    expect(view.dom.querySelector('details')?.hasAttribute('open')).toBe(true);
    expect(view.dom.querySelector('[data-md-align="center"]')).not.toBeNull();
    expect(raw(doc).some(part => part.includes('onerror'))).toBe(true);
    expect(serializeMarkdown(doc)).toContain('onerror');
  });

  it('sanitizes external paste independently from source raw preservation', () => {
    const clean = sanitizePastedHtml('<p onclick="x()">ok</p><script>bad()</script><custom><b>text</b></custom>');
    expect(clean.querySelector('script,[onclick]')).toBeNull();
    expect(clean.textContent).toContain('ok');
    expect(clean.textContent).toContain('text');
  });
});

describe('remote image exception', () => {
  it('re-evaluates a live setting before src assignment, with no-referrer', () => {
    let allowed = true;
    const host = document.createElement('div'); document.body.append(host);
    const view = new EditorView(host, {
      state: EditorState.create({ doc: parseMarkdown('![alt](https://example.test/a.png)'), plugins: [imageNodeViewPlugin({ allowRemoteImages: () => allowed })] }),
      editable: () => true,
    });
    views.push(view);
    const image = () => required(view.dom.querySelector<HTMLImageElement>('.md-image'));
    expect(image().getAttribute('src')).toBe('https://example.test/a.png');
    expect(image().referrerPolicy).toBe('no-referrer');
    allowed = false; view.updateState(view.state);
    expect(image().hasAttribute('src')).toBe(false);
    allowed = true; view.updateState(view.state);
    expect(image().getAttribute('src')).toBe('https://example.test/a.png');
  });

  it('keeps the CSP allow-list exact for every directive (incl. the zasset scheme on non-Windows)', () => {
    const config = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8')) as { app: { security: { csp: string } } };
    const directives = new Map(config.app.security.csp.split(';').map(part => {
      const [name, ...values] = part.trim().split(/\s+/); return [name, values.join(' ')];
    }));
    expect(directives.get('img-src')).toBe("'self' data: asset: http://asset.localhost http://zasset.localhost zasset: zasset://localhost https: http:");
    expect(directives.get('default-src')).toBe("'self'");
    expect(directives.get('script-src')).toBe("'self'");
    expect(directives.get('connect-src')).toBe("'self' ipc: http://ipc.localhost asset: http://asset.localhost http://zasset.localhost zasset: zasset://localhost");
    expect(directives.get('style-src')).toBe("'self' 'unsafe-inline'");
    expect(directives.get('font-src')).toBe("'self' data:");
    expect(directives.get('object-src')).toBe("'none'");
    expect(directives.get('base-uri')).toBe("'self'");
    expect(directives.get('form-action')).toBe("'none'");
    expect(directives.get('frame-src')).toBe("'none'");
  });
});
