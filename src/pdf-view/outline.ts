import { t } from '../common/i18n';
import type { PDFDocumentProxy } from './engine';

export interface PdfOutlineNode {
  title: string;
  level: number;
  /** One-based local page number; null means the row cannot be navigated. */
  pageNumber: number | null;
  kind: 'page' | 'external' | 'invalid';
  children: PdfOutlineNode[];
}
export interface PdfOutlineRow {
  line: number;
  name: string;
  level: number;
  enabled: boolean;
  node: PdfOutlineNode;
}

function validPage(value: unknown, total: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= total;
}

/** The shape pdf.js returns from getOutline(); kept structural so tests can pass plain objects. */
interface RawOutlineNode {
  title?: string;
  url?: string | null;
  dest?: unknown;
  items?: RawOutlineNode[];
}

/** Resolve only PDF page destinations. No URI/action handler is consulted or executed. */
export async function resolvePdfDestination(doc: PDFDocumentProxy, destination: unknown): Promise<number | null> {
  try {
    const explicit = typeof destination === 'string' ? await doc.getDestination(destination) : destination;
    if (!Array.isArray(explicit) || !explicit.length) return null;
    const reference = explicit[0];
    let pageNumber: number;
    if (typeof reference === 'number') {
      // PDF.js explicit destinations use a zero-based index for numeric page refs.
      pageNumber = Number.isInteger(reference) ? reference + 1 : NaN;
    } else if (reference && typeof reference === 'object' &&
        Number.isInteger((reference as { num?: unknown }).num) && Number.isInteger((reference as { gen?: unknown }).gen)) {
      const index = await doc.getPageIndex(reference as { num: number; gen: number });
      pageNumber = index + 1;
    } else {
      return null;
    }
    return validPage(pageNumber, doc.numPages) ? pageNumber : null;
  } catch {
    // A malformed named/reference target disables just this outline row.
    return null;
  }
}

/** Preserve the complete hierarchy, including non-navigable grouping/external rows. */
export async function loadPdfOutline(doc: PDFDocumentProxy): Promise<PdfOutlineNode[]> {
  const outline: RawOutlineNode[] = await doc.getOutline() ?? [];
  const visit = async (nodes: readonly RawOutlineNode[], level: number): Promise<PdfOutlineNode[]> => {
    const result: PdfOutlineNode[] = [];
    for (const node of nodes) {
      const hasUrl = typeof node.url === 'string' && node.url.length > 0;
      const pageNumber = !hasUrl && (typeof node.dest === 'string' || Array.isArray(node.dest))
        ? await resolvePdfDestination(doc, node.dest) : null;
      const children = Array.isArray(node.items) ? await visit(node.items, level + 1) : [];
      result.push({
        title: typeof node.title === 'string' ? node.title : '',
        level,
        pageNumber,
        kind: hasUrl ? 'external' : pageNumber === null ? 'invalid' : 'page',
        children,
      });
    }
    return result;
  };
  return visit(outline, 1);
}

export function flattenPdfOutline(nodes: readonly PdfOutlineNode[]): PdfOutlineRow[] {
  const rows: PdfOutlineRow[] = [];
  const visit = (items: readonly PdfOutlineNode[]) => {
    for (const node of items) {
      rows.push({ line: node.pageNumber ?? 0, name: node.title, level: node.level, enabled: node.pageNumber !== null, node });
      visit(node.children);
    }
  };
  visit(nodes);
  return rows;
}

/** Small embeddable panel for the shell sidebar. Invalid and URL rows are real disabled buttons. */
export class PdfOutlinePanel {
  private readonly root: HTMLDivElement;
  private destroyed = false;
  constructor(
    host: HTMLElement,
    nodes: readonly PdfOutlineNode[],
    private navigate: (node: PdfOutlineNode) => void | Promise<void>,
  ) {
    this.root = host.ownerDocument.createElement('div');
    this.root.className = 'pdf-outline';
    if (!nodes.length) {
      const empty = host.ownerDocument.createElement('div');
      empty.className = 'pdf-outline-empty';
      empty.setAttribute('role', 'status');
      empty.textContent = t('outline.empty');
      this.root.append(empty);
    } else {
      this.root.append(this.tree(nodes, host.ownerDocument));
    }
    host.replaceChildren(this.root);
  }
  private tree(nodes: readonly PdfOutlineNode[], doc: Document): HTMLUListElement {
    const list = doc.createElement('ul');
    list.className = 'pdf-outline-level';
    for (const node of nodes) {
      const item = doc.createElement('li');
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'sym-item pdf-outline-item';
      button.textContent = node.title;
      button.title = node.title;
      button.dataset.level = String(node.level);
      button.setAttribute('aria-level', String(node.level));
      button.style.paddingLeft = `${(node.level - 1) * 12 + 8}px`;
      button.disabled = node.pageNumber === null;
      if (node.pageNumber !== null) {
        button.dataset.page = String(node.pageNumber);
        button.addEventListener('click', () => {
          if (!this.destroyed && node.pageNumber !== null) {
            void Promise.resolve(this.navigate(node)).catch(() => {});
          }
        });
      } else {
        button.dataset.invalidTarget = node.kind;
      }
      item.append(button);
      if (node.children.length) item.append(this.tree(node.children, doc));
      list.append(item);
    }
    return list;
  }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.root.remove();
  }
}
