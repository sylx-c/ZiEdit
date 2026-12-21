// export-layout —— 受控导出排版字段、原创预设与损坏配置安全回退。
// 仅包含受控排版参数，不含文档路径、授权信息、任意脚本或外部样式。

export type PaperSize = 'A4' | 'Letter' | 'A3';
export type ExportFormat = 'docx' | 'pdf' | 'html';

export interface ExportMarginsMm {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export interface LayoutPreset {
  readonly presetId: string;
  readonly name: string;
  readonly paper: PaperSize;
  readonly margins: ExportMarginsMm;
  readonly fontSizePt: number;
  readonly lineHeight: number;
  readonly headingNumbering: boolean;
  readonly includeToc: boolean;
  readonly includeCover: boolean;
  readonly headerText: string;
  readonly footerText: string;
  readonly showPageNumbers: boolean;
  readonly repeatTableHeader: boolean;
}

export const BUILTIN_LAYOUT_PRESETS: readonly LayoutPreset[] = Object.freeze([
  Object.freeze({
    presetId: 'standard-a4',
    name: '标准 A4',
    paper: 'A4',
    margins: Object.freeze({ top: 20, right: 20, bottom: 20, left: 20 }),
    fontSizePt: 11,
    lineHeight: 1.5,
    headingNumbering: false,
    includeToc: false,
    includeCover: false,
    headerText: '',
    footerText: '',
    showPageNumbers: true,
    repeatTableHeader: true,
  }),
  Object.freeze({
    presetId: 'report-a4',
    name: '报告 A4（目录与编号）',
    paper: 'A4',
    margins: Object.freeze({ top: 22, right: 20, bottom: 22, left: 20 }),
    fontSizePt: 10.5,
    lineHeight: 1.55,
    headingNumbering: true,
    includeToc: true,
    includeCover: true,
    headerText: '',
    footerText: '',
    showPageNumbers: true,
    repeatTableHeader: true,
  }),
  Object.freeze({
    presetId: 'compact-letter',
    name: '紧凑 Letter',
    paper: 'Letter',
    margins: Object.freeze({ top: 15, right: 15, bottom: 15, left: 15 }),
    fontSizePt: 10,
    lineHeight: 1.4,
    headingNumbering: false,
    includeToc: false,
    includeCover: false,
    headerText: '',
    footerText: '',
    showPageNumbers: true,
    repeatTableHeader: true,
  }),
]);

export const DEFAULT_LAYOUT_PRESET: LayoutPreset = BUILTIN_LAYOUT_PRESETS[0]!;

const clampNum = (v: unknown, min: number, max: number, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;

const cleanText = (v: unknown, maxLen = 120): string =>
  typeof v === 'string' ? v.replace(/[\r\n\0]/g, '').slice(0, maxLen) : '';

/** 校验并归一化用户排版预设；损坏、越界或夹带非法字段时安全回退默认值，绝不抛错。 */
export function sanitizeLayoutPreset(raw: unknown): LayoutPreset {
  if (!raw || typeof raw !== 'object') return DEFAULT_LAYOUT_PRESET;
  const r = raw as Record<string, unknown>;
  const paper: PaperSize = r.paper === 'Letter' || r.paper === 'A3' || r.paper === 'A4' ? r.paper : DEFAULT_LAYOUT_PRESET.paper;
  const m = (r.margins && typeof r.margins === 'object' ? r.margins : {}) as Record<string, unknown>;
  const dm = DEFAULT_LAYOUT_PRESET.margins;
  return {
    presetId: cleanText(r.presetId, 64) || DEFAULT_LAYOUT_PRESET.presetId,
    name: cleanText(r.name, 64) || DEFAULT_LAYOUT_PRESET.name,
    paper,
    margins: {
      top: clampNum(m.top, 5, 60, dm.top),
      right: clampNum(m.right, 5, 60, dm.right),
      bottom: clampNum(m.bottom, 5, 60, dm.bottom),
      left: clampNum(m.left, 5, 60, dm.left),
    },
    fontSizePt: clampNum(r.fontSizePt, 8, 24, DEFAULT_LAYOUT_PRESET.fontSizePt),
    lineHeight: clampNum(r.lineHeight, 1.0, 2.5, DEFAULT_LAYOUT_PRESET.lineHeight),
    headingNumbering: r.headingNumbering === true,
    includeToc: r.includeToc === true,
    includeCover: r.includeCover === true,
    headerText: cleanText(r.headerText, 120),
    footerText: cleanText(r.footerText, 120),
    showPageNumbers: r.showPageNumbers !== false,
    repeatTableHeader: r.repeatTableHeader !== false,
  };
}

/** 提取导出给用户预设存储的纯受控对象（显式排除任何路径或授权字段）。 */
export function pickLayoutPresetFields(preset: LayoutPreset): LayoutPreset {
  return sanitizeLayoutPreset({
    presetId: preset.presetId,
    name: preset.name,
    paper: preset.paper,
    margins: preset.margins,
    fontSizePt: preset.fontSizePt,
    lineHeight: preset.lineHeight,
    headingNumbering: preset.headingNumbering,
    includeToc: preset.includeToc,
    includeCover: preset.includeCover,
    headerText: preset.headerText,
    footerText: preset.footerText,
    showPageNumbers: preset.showPageNumbers,
    repeatTableHeader: preset.repeatTableHeader,
  });
}
