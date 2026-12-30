// @vitest-environment jsdom
// i18n 一致性单测（001 规则 26 界面多语言 / 工程红线：不自造术语、文案全覆盖）
// 双向守护：① 中英字典 key 对齐且占位符一致 ② 代码引用的 key 必在字典、字典 key 必被引用（无缺失、无冗余）
/// <reference types="vite/client" />
import { hasOwnKey } from './has-own-key';
import { afterEach, describe, expect, it } from 'vitest';
import { dict, humanizeBackendError, pptxLimitLabel, setLang, t, tf, type Lang } from './i18n';

// 源码原始文本（?raw）：排除测试、i18n 主模块与两份语言表，避免自引用
const SOURCES = import.meta.glob('../**/*.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const CODE = Object.entries(SOURCES).filter(
  // glob 的键相对于本文件所在目录（'./i18n.ts'、'../shell/app.ts'），按「common/i18n.ts」结尾匹配永远不成立：
  // 字典文件此前被当成代码扫描，每个 key 都「引用」了自己，无冗余 key 的断言恒成立。
  // 两份语言表（i18n/zh-CN.ts、i18n/en-US.ts）同理精确排除——键名出现在表里不是「使用证据」；
  // i18n/errors.ts（后端错误码 → key 映射）不在排除之列，它的字面量是真实引用。
  ([p]) => !p.endsWith('.test.ts')
    && !/(^|[\\/])i18n\.ts$/.test(p)
    && !/(^|[\\/])i18n[\\/](?:zh-CN|en-US)\.ts$/.test(p)
);
// i18n.ts 里字典之后的部分（后端错误码 → 文案 key 的映射表等）仍然是引用，单独并入
const I18N_TABLES = Object.entries(SOURCES)
  .filter(([p]) => /(^|[\\/])i18n\.ts$/.test(p))
  .map(([p, raw]) => [p, raw.slice(raw.indexOf('const DICTS'))] as [string, string]);
CODE.push(...I18N_TABLES);
// 两份语言表的原始文本（仅供下方口径反例使用，不进消费集合）
const DICT_TABLES = Object.entries(SOURCES).filter(([p]) => /(^|[\\/])i18n[\\/](?:zh-CN|en-US)\.ts$/.test(p));

const ZH = dict('zh-CN');
const EN = dict('en-US');
const ZH_KEYS = Object.keys(ZH);
const EN_KEYS = Object.keys(EN);

// i18n key 前缀取自字典自身（key 形态：前缀.路径），避免写死清单
const PREFIXES = [...new Set(ZH_KEYS.map(k => k.split('.')[0]))].sort();
const KEY_RE = new RegExp(`^(?:${PREFIXES.join('|')})\\.[A-Za-z0-9.]+$`);
const LITERAL_RE = /'([a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)+)'/g;

/** 剥离注释与动作 id：action id 与 i18n key 形态相同但语义无关，避免误判 */
function stripNoise(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1')
    .replace(/\b(?:id|action)\s*:\s*'[^']*'/g, ' ')
    .replace(/\breg\.(?:run|get)\(\s*'[^']*'/g, ' ');
}

/** 给定 (路径, 原始文本) 集合，取其中出现的所有合法 i18n key 字面量（含三元、数组、映射表等间接引用形态）。
 *  参数化是为了下方「消费集合口径」的反例：同一套判定既能跑真实消费代码，也能跑合成输入。 */
function keysReferencedBy(entries: Array<[string, string]>): Set<string> {
  const out = new Set<string>();
  for (const [, raw] of entries) {
    for (const m of stripNoise(raw).matchAll(LITERAL_RE)) if (KEY_RE.test(m[1])) out.add(m[1]);
  }
  return out;
}

const placeholders = (s: string): string[] => [...s.matchAll(/\{(\d+)\}/g)].map(m => m[1]).sort();

describe('i18n 字典', () => {
  it('中英 key 完全对齐', () => {
    expect([...EN_KEYS].sort()).toEqual([...ZH_KEYS].sort());
  });

  it('无空文案', () => {
    for (const k of ZH_KEYS) {
      expect(ZH[k].length, `zh-CN 缺失文案：${k}`).toBeGreaterThan(0);
      expect(EN[k].length, `en-US 缺失文案：${k}`).toBeGreaterThan(0);
    }
  });

  it('中英同一 key 的插值占位符一致', () => {
    const bad = ZH_KEYS.filter(k => EN[k] !== undefined && placeholders(ZH[k]).join() !== placeholders(EN[k]).join());
    expect(bad, `占位符不一致：${bad.join(', ')}`).toEqual([]);
  });
});

describe('i18n 与代码的双向一致', () => {
  const used = keysReferencedBy(CODE);

  it('代码引用的 key 都在字典里（无缺失 key）', () => {
    expect([...used].filter(k => !hasOwnKey(ZH, k))).toEqual([]);
  });

  it('字典 key 都被代码引用（无冗余 key）', () => {
    // 模板字符串拼出来的 key（快捷键帮助章节、表格右键的复制项、附件状态、导出问题级别）字面量扫描看不到，按形态放行
    const dynamic = [/^help\.[hb]\./, /^csv\.copy(Cell|Selection|Row)$/, /^wf\.assetState\./, /^wf\.severity\./];
    // 存量未引用（或引用方式待核实）的 key：登记在此只增不减——新增的死 key 会让这条断言失败，
    // 清理存量时从这里逐条删掉
    const knownUnused = new Set([
        "pptx.find",
        "sidebar.more",
        "exit.dirtyMsg",
        "exit.saveExit",
        "menu.fontGroup",
        "menu.zoomGroup",
        "csv.formulaToggleTitle",
        "msg.notFound",
        "find.case",
        "find.word",
        "find.regex",
        "csv.editTooLarge",
        "img.fitToggle",
        "pdf.pageOf",
        "cmp.prevDiff",
        "cmp.nextDiff",
        "ed.seqPrompt",
        "md.unmappableAsk",
        "md.tablePendingComposition",
        "about.version",
        "set.ihCreds",
        "col.fill",
        "col.number",
        "col.upper",
        "col.lower",
        "col.delete",
        "col.cut",
        "col.paste",
        "col.sum",
        "col.left",
        "col.center",
        "col.right",
        "col.sumInsert",
        "col.blank",
        "col.increment",
        "col.decrement",
        "md.localImageUnavailable",
        "md.openExternal",
        "csv.column"
    ]);
    expect(ZH_KEYS.filter(k => !used.has(k) && !dynamic.some(re => re.test(k)) && !knownUnused.has(k))).toEqual([]);
  });
});

// 消费集合口径的反例（防「词典给死键提供使用证据」漏报回归）：
// 语言表混入消费集合时，表里的键名字面量会被字面量扫描当成「引用」，死键永不被识破。
describe('消费集合口径：两份语言表不算消费代码', () => {
  it('反例：语言表混入消费集合会伪造使用证据，排除后死键如实暴露', () => {
    // 只存在于语言表、消费代码里没有的字面量：混入语言表后被误判为「已引用」
    const dynamic = [/^help\.[hb]\./, /^csv\.copy(Cell|Selection|Row)$/, /^wf\.assetState\./, /^wf\.severity\./];
    const usedInCode = keysReferencedBy(CODE);
    const dictOnlyKeys = ZH_KEYS.filter(k => !usedInCode.has(k) && !dynamic.some(re => re.test(k)));
    expect(dictOnlyKeys.length, '词典里存在当前未被消费代码引用的 key（已知死键清单覆盖它们）').toBeGreaterThan(0);
    const masked = keysReferencedBy([...CODE, ...DICT_TABLES]);
    for (const key of dictOnlyKeys) expect(masked.has(key), `混入语言表后 ${key} 被词典键名掩盖`).toBe(true);
  });

  it('同一判定器对真实消费代码仍有效：字面量引用可被识别，且两份语言表确实不在消费集合里', () => {
    const consumers: Array<[string, string]> = [['consumer.ts', "const label = t('menu.fileF');"]];
    expect(keysReferencedBy(consumers).has('menu.fileF')).toBe(true);
    // 排除生效：消费集合里没有两份语言表（判定器本身会把表内键名当字面量，全靠这里的精确排除）
    expect(DICT_TABLES.length).toBe(2);
    expect(CODE.some(([p]) => /(^|[\\/])i18n[\\/](?:zh-CN|en-US)\.ts$/.test(p))).toBe(false);
  });
});

describe('t / tf', () => {
  it('取当前语言文案，缺 key 回退为 key 本身', () => {
    expect(t('__no_such_key__')).toBe('__no_such_key__');
    expect(t('common.ok').length).toBeGreaterThan(0);
  });

  it('tf 按 {0}/{1} 插值（英文语序可调整）', () => {
    expect(tf('__nope__{0}-{1}', 'a', 2)).toBe('__nope__a-2');
    expect(tf('msg.saved', 'S')).toBe('已保存：S');
  });
});

const SENTINEL = /\b[A-Z]{3,}_[A-Z0-9_]+\b/;

/** 同一条后端消息在中英文下的呈现；两种语言都必须给出各自词典里的说明 */
function shownInBothLanguages(raw: string): Record<Lang, string> {
  const shown = { 'zh-CN': '', 'en-US': '' } as Record<Lang, string>;
  for (const lang of ['zh-CN', 'en-US'] as const) {
    setLang(lang);
    shown[lang] = humanizeBackendError(raw);
  }
  return shown;
}

describe('humanizeBackendError：后端大写哨兵换成人话', () => {
  afterEach(() => setLang('zh-CN'));

  it.each([
    ['OOXML_PACKAGE_LIMIT:100MiB', '100MiB'],
    ['OOXML_TEXT_LIMIT:10MiB', '10MiB'],
    ['OOXML_XML_LIMIT:word/document.xml', 'word/document.xml'],
    ['OOXML_LINE_LIMIT:4MiB', '4MiB'],
    ['OOXML_ZIP_BOMB_LIMIT:entries>10000', ''],
    ['XLSX_RECORD_LIMIT:4MiB', '4MiB'],
    ['XLSX_SHEET_LIMIT:64', '64'],
    ['XLSX_CELL_LIMIT:32KiB', '32KiB'],
    ['XLSX_COLUMN_LIMIT:1024', '1024'],
    ['XLSX_ROW_LIMIT_OR_ORDER:200000', '200000'],
    ['XLSX_DIFF_LIMIT:20000', '20000'],
  ])('上限哨兵 %s：中英文都是含明细的说明，大写哨兵不再露出', (raw, detail) => {
    const shown = shownInBothLanguages(raw);
    for (const lang of ['zh-CN', 'en-US'] as const) {
      expect(shown[lang], lang).not.toMatch(SENTINEL);
      expect(shown[lang], lang).not.toBe(raw);
      if (detail) expect(shown[lang], lang).toContain(detail);
    }
    expect(shown['en-US']).not.toBe(shown['zh-CN']);
  });

  it('哨兵夹在其他文字里时只替换哨兵本身，其余信息保留', () => {
    setLang('en-US');
    const text = humanizeBackendError('read a.xlsx: XLSX_SHEET_LIMIT:64');
    expect(text).toMatch(/^read a\.xlsx: [A-Za-z].*64/);
    expect(text).not.toContain('XLSX_');
  });

  it('没有明细的上限哨兵给出通用说明，不留空括号或连续空格', () => {
    for (const lang of ['zh-CN', 'en-US'] as const) {
      setLang(lang);
      const text = humanizeBackendError('XLSX_SHEET_LIMIT');
      expect(text, lang).not.toMatch(SENTINEL);
      expect(text, lang).not.toMatch(/[（(]\s*[）)]|\s{2,}/);
    }
  });

  it.each([
    ['Unknown encoding: GBK', 'GBK'],
    ['Unsupported encoding: UTF-32LE', 'UTF-32LE'],
    ['UNMAPPABLE:GBK', 'GBK'],
    ['Characters cannot be written back in this encoding', ''],
    ['CSV_UNMAPPABLE:Characters cannot be written back in this encoding', ''],
  ])('编码写回错误「%s」：两种语言都有说明，内部英文消息与哨兵不再直接露出', (raw, detail) => {
    const shown = shownInBothLanguages(raw);
    for (const lang of ['zh-CN', 'en-US'] as const) {
      expect(shown[lang], lang).not.toBe(raw);
      expect(shown[lang], lang).not.toMatch(/UNMAPPABLE|cannot be written back|Unknown encoding|Unsupported encoding/);
      if (detail) expect(shown[lang], lang).toContain(detail);
    }
    expect(shown['en-US']).not.toBe(shown['zh-CN']);
  });

  it('表格编辑会话不可用时保存被拒（CSV_EDIT_DISABLED，前端抛出的哨兵）：两种语言都有说明，哨兵不露出', () => {
    const shown = shownInBothLanguages('CSV_EDIT_DISABLED');
    for (const lang of ['zh-CN', 'en-US'] as const) {
      expect(shown[lang], lang).not.toBe('CSV_EDIT_DISABLED');
      expect(shown[lang], lang).not.toBe('backend.csvEditDisabled');
    }
    expect(shown['en-US']).not.toBe(shown['zh-CN']);
  });

  it('被淘汰表格的修改暂时无法写回的提示：两种语言都有，带数量占位', () => {
    for (const lang of ['zh-CN', 'en-US'] as const) {
      setLang(lang);
      expect(tf('csv.editsHeld', 3), lang).toContain('3');
      expect(tf('csv.editsHeld', 3), lang).not.toBe('csv.editsHeld');
    }
  });

  it.each([
    ['DIR_FORBIDDEN_ROOT', ''],
    ['DIR_FORBIDDEN_ROOT:relative', ''],
    ['DIR_FORBIDDEN_SYSTEM', ''],
    ['DIR_NOT_DIRECTORY', ''],
    ['EXPORT_BUSY', ''],
    ['EXPORT_TIMEOUT', ''],
    ['EXPORT_PATH_INVALID', ''],
    ['EXPORT_PRINT_UNAVAILABLE', ''],
    ['EXPORT_IO:disk full (os error 112)', 'disk full (os error 112)'],
    ['DOC_OPEN:no indexable text', ''],
    ['XLSX_OPEN:bad zip', ''],
  ])('目录 / 导出 / 文档读取哨兵「%s」：两种语言都有说明，大写哨兵不再露出', (raw, detail) => {
    const shown: Record<string, string> = {};
    for (const lang of ['zh-CN', 'en-US'] as const) {
      setLang(lang);
      shown[lang] = humanizeBackendError(raw);
      expect(shown[lang], lang).not.toMatch(SENTINEL);
      if (detail) expect(shown[lang], lang).toContain(detail);
    }
    expect(shown['en-US']).not.toBe(shown['zh-CN']);
  });

  it.each(['E6007', 'E6008', 'E6009', 'E6010:host not allowed', 'E6011', 'E6003', 'E6011:vault-locked'])('图床错误码「%s」：两种语言都有说明，E6 前缀不再露出', raw => {
    for (const lang of ['zh-CN', 'en-US'] as const) {
      setLang(lang);
      expect(humanizeBackendError(raw), lang).not.toMatch(/\bE6\d{3}\b/);
      expect(humanizeBackendError(raw), lang).not.toBe(raw);
    }
  });

  it('钥匙串锁定有专用说明，不落进「未保存凭据 / 密文损坏」', () => {
    for (const lang of ['zh-CN', 'en-US'] as const) {
      setLang(lang);
      const locked = humanizeBackendError('E6011:vault-locked');
      expect(locked).toBe(t('ih.E6011Locked'));
      expect(locked).not.toBe(humanizeBackendError('E6011'));
      expect(locked).not.toBe(humanizeBackendError('E6011:vault-corrupted'));
    }
  });

  it('图床错误码带状态码与响应体：两个占位都填入', () => {
    setLang('en-US');
    const text = humanizeBackendError('E6005:503:slow down');
    expect(text).toContain('503');
    expect(text).toContain('slow down');
  });

  it('不是哨兵的消息原样返回（未知错误不丢信息）', () => {
    setLang('zh-CN');
    expect(humanizeBackendError('EXISTS')).toBe('EXISTS');
    expect(humanizeBackendError('read failed: disk I/O error')).toBe('read failed: disk I/O error');
  });
});

describe('pptxLimitLabel：幻灯片上限提示码', () => {
  afterEach(() => setLang('zh-CN'));

  it('PPTX_REL_IGNORED 有可读说明，并保留代码供排障', () => {
    setLang('zh-CN');
    expect(pptxLimitLabel('PPTX_REL_IGNORED')).toMatch(/^[一-鿿][^（）()]*（PPTX_REL_IGNORED）$/);
    setLang('en-US');
    expect(pptxLimitLabel('PPTX_REL_IGNORED')).toMatch(/^[A-Za-z][^（）]* \(PPTX_REL_IGNORED\)$/);
  });

  it('括号跟随界面语言：中文全角、英文半角，不混排', () => {
    setLang('zh-CN');
    expect(pptxLimitLabel('PPTX_SLIDE_LIMIT:512')).toBe(`${dict('zh-CN')['pptx.limit.slides']}（PPTX_SLIDE_LIMIT:512）`);
    setLang('en-US');
    expect(pptxLimitLabel('PPTX_SLIDE_LIMIT:512')).toBe(`${dict('en-US')['pptx.limit.slides']} (PPTX_SLIDE_LIMIT:512)`);
  });
});
