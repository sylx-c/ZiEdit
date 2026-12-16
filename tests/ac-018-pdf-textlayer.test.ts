// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ render: vi.fn(), update: vi.fn(), cancel: vi.fn() }));
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({ TextLayer: class {
  textDivs = [document.createElement('span')];
  textContentItemsStr = ['正文'];
  constructor(private options: { container: HTMLElement; viewport: { rotation: number } }) {
    this.textDivs[0].textContent = '正文';
    options.container.dataset.rotation = String(options.viewport.rotation);
  }
  render() { return api.render(this.options); }
  update(options: unknown) { api.update(options); }
  cancel() { api.cancel(); }
} }));
import { PdfTextLayer } from '../src/pdf-view/text-layer';

const page = { streamTextContent: vi.fn(() => new ReadableStream()) } as never;
const views: PdfTextLayer[] = [];
beforeEach(() => { api.render.mockClear(); api.render.mockResolvedValue(undefined); api.update.mockClear(); api.cancel.mockClear(); });
afterEach(() => { views.splice(0).forEach(view => { view.cancel(); }); document.body.replaceChildren(); });
function viewport(scale: number, rotation = 0) {
  return { width: 100 * scale, height: 200 * scale, scale, rotation, userUnit: 1 } as never;
}

describe('PDF TextLayer', () => {
  it('uses CSS pixels, exposes text handles and updates DPR without replacing the DOM', async () => {
    const host = document.createElement('div'); document.body.append(host);
    const layer = new PdfTextLayer(page, viewport(2), host); views.push(layer);
    const handle = await layer.ready;
    expect(handle?.textContentItemsStr).toEqual(['正文']);
    expect(handle?.element.style.width).toBe('200px');
    expect(handle?.element.style.height).toBe('400px');
    expect(handle?.element.style.getPropertyValue('--scale-factor')).toBe('2');
    const element = handle?.element;
    await layer.refreshDpr(viewport(3));
    expect(api.update).toHaveBeenCalledOnce();
    expect(handle?.element).toBe(element);
  });

  it('swaps width and height for sideways pages and cancels both stream and detached DOM', async () => {
    const host = document.createElement('div'); document.body.append(host);
    const layer = new PdfTextLayer(page, viewport(2, 90), host); views.push(layer);
    await layer.ready;
    expect(host.querySelector('.pdf-text-layer')?.getAttribute('style')).toContain('width: 400px');
    expect(host.querySelector('.pdf-text-layer')?.getAttribute('style')).toContain('height: 200px');
    layer.cancel(); layer.cancel();
    expect(api.cancel).toHaveBeenCalledTimes(1);
    expect(host.querySelector('.pdf-text-layer')).toBeNull();
    await layer.refreshDpr(viewport(4, 90));
    expect(api.update).not.toHaveBeenCalled();
  });

  it('does not deliver a late render after cancellation', async () => {
    let finish!: () => void;
    api.render.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const host = document.createElement('div'); document.body.append(host);
    const layer = new PdfTextLayer(page, viewport(1), host); views.push(layer);
    await vi.waitFor(() => expect(api.render).toHaveBeenCalled());
    layer.cancel(); finish();
    expect(await layer.ready).toBeNull();
    expect(host.querySelector('.pdf-text-layer')).toBeNull();
  });
});
