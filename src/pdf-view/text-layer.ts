import type { PDFPageProxy } from './engine';
import type { TextLayer, TextLayerParameters } from 'pdfjs-dist/types/src/display/text_layer';
import './text-layer.css';

type Viewport = TextLayerParameters['viewport'];

/** The arrays share PDF.js item order, including items without a mounted span. */
export interface PdfTextLayerHandle {
  element: HTMLElement;
  textDivs: readonly HTMLElement[];
  textContentItemsStr: readonly string[];
}

export class PdfTextLayer {
  private element = document.createElement('div');
  private layer?: TextLayer;
  private cancelled = false;
  readonly ready: Promise<PdfTextLayerHandle | null>;

  constructor(page: PDFPageProxy, viewport: Viewport, pageBox: HTMLElement) {
    this.element.className = 'pdf-text-layer';
    pageBox.append(this.element);
    this.ready = this.render(page, viewport).catch(() => {
      // A failed text stream must not take down an otherwise readable page.
      this.cancel();
      return null;
    });
  }

  private async render(page: PDFPageProxy, viewport: Viewport): Promise<PdfTextLayerHandle | null> {
    const { TextLayer } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    if (this.cancelled) return null;
    const { element } = this;
    const layer = new TextLayer({
      textContentSource: page.streamTextContent(), container: element, viewport,
    }); this.layer = layer;
    const sideways = viewport.rotation % 180 !== 0;
    // PDF.js lays out text in unrotated coordinates. Use exact CSS pixels and
    // rotate the unrounded box as a unit, matching the page/canvas rectangle.
    element.style.width = `${sideways ? viewport.height : viewport.width}px`;
    element.style.height = `${sideways ? viewport.width : viewport.height}px`;
    element.style.setProperty('--scale-factor', String(viewport.scale));
    element.style.setProperty('--total-scale-factor', String(viewport.scale * viewport.userUnit));
    await layer.render();
    return this.cancelled ? null : { element, textDivs: layer.textDivs, textContentItemsStr: layer.textContentItemsStr };
  }

  async refreshDpr(viewport: Viewport): Promise<void> {
    if (await this.ready && !this.cancelled) this.layer?.update({ viewport });
  }

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    // Detach immediately so a pending stream can never paint into a reused page.
    this.element.remove();
    this.layer?.cancel();
  }
}
