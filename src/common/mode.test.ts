import { describe, expect, it } from 'vitest';
import {
  defaultModeFor, editableFile, lineBatchAllowed, menuWysiwygEligible, migrateLegacySettings, normalizeMdDefaultMode, sanitize,
  wysiwygEligibleFile, EDIT_LIMIT, WYSIWYG_LIMIT, type ModeMeta,
} from './mode';

const md = (over: Partial<ModeMeta> = {}): ModeMeta => ({ language: 'Markdown', isDraft: false, readonly: false, size: 1000, ...over });
const code = (over: Partial<ModeMeta> = {}): ModeMeta => md({ language: 'TypeScript', ...over });

describe('default open mode', () => {
  it('opens existing Markdown files in the rendered preview and ordinary text in source', () => {
    expect(defaultModeFor(md(), {})).toBe('md');
    expect(defaultModeFor(md({ isDraft: true }), {})).toBe('md');
    expect(defaultModeFor(md({ readonly: true }), {})).toBe('md');
    expect(defaultModeFor(code(), { defaultOpenMode: 'view' } as never)).toBe('edit');
    expect(defaultModeFor(md({ isDraft: true, language: null }), {})).toBe('edit');
  });

  it('honours an explicit preference; unknown or retired values fall back to the preview', () => {
    expect(defaultModeFor(md(), { mdDefaultMode: 'preview' })).toBe('md');
    expect(defaultModeFor(md(), { mdDefaultMode: 'ir' })).toBe('wysiwyg');
    expect(defaultModeFor(md(), { mdDefaultMode: 'source' })).toBe('edit');
    expect(defaultModeFor(md(), { mdDefaultMode: 'split' as never })).toBe('md');
    expect(normalizeMdDefaultMode('ir')).toBe('ir');
    expect(normalizeMdDefaultMode('source')).toBe('source');
    for (const bad of ['split', '', null, undefined, 3, {}]) expect(normalizeMdDefaultMode(bad)).toBe('preview');
  });

  it('keeps writable buffers for read-only files and drafts', () => {
    expect(editableFile(code({ readonly: true }))).toBe(true);
    expect(editableFile(code({ isDraft: true, size: EDIT_LIMIT + 1 }))).toBe(true);
    expect(sanitize('edit', code({ size: EDIT_LIMIT }))).toBe('edit');
    expect(sanitize('edit', code({ size: EDIT_LIMIT + 1 }))).toBeNull();
    expect(defaultModeFor(code({ size: EDIT_LIMIT + 1 }), {})).toBe('view');
    expect(sanitize('view', code({ isDraft: true }))).toBeNull();
  });

  it('migrates legacy split only for Markdown and rejects corrupt choices', () => {
    expect(sanitize('split', md())).toBe('edit');
    expect(sanitize('split', code())).toBeNull();
    expect(sanitize('made-up', md())).toBeNull();
    expect(sanitize(undefined, md())).toBeNull();
    expect(sanitize('csv', code())).toBeNull();
    expect(sanitize('csv', code({ language: 'CSV' }))).toBe('csv');
  });
});

describe('rendered modes', () => {
  it('admits exactly 4 MiB and rejects one byte more', () => {
    expect(WYSIWYG_LIMIT).toBe(4 * 1024 * 1024);
    const MiB = 1024 * 1024;
    expect(wysiwygEligibleFile(md({ size: 512 * 1024 + 1 }))).toBe(true);
    for (const size of [1 * MiB, 2 * MiB, 4 * MiB]) {
      expect(sanitize('md', md({ size }))).toBe('md');
      expect(sanitize('wysiwyg', md({ size }))).toBe('wysiwyg');
      expect(menuWysiwygEligible('Markdown', size)).toBe(true);
    }
    expect(wysiwygEligibleFile(md({ size: 4 * MiB + 1 }))).toBe(false);
    expect(sanitize('md', md({ size: 4 * MiB + 1 }))).toBe('edit');
    expect(sanitize('wysiwyg', md({ size: 4 * MiB + 1 }))).toBe('edit');
    expect(menuWysiwygEligible('Markdown', 4 * MiB + 1)).toBe(false);
  });

  it.each([['preview', 'md'], ['ir', 'wysiwyg'], ['source', 'edit']] as const)('keeps the %s preference and uses the same byte boundaries', (preference, mode) => {
    const settings = { mdDefaultMode: preference };
    expect(defaultModeFor(md({ size: WYSIWYG_LIMIT }), settings)).toBe(mode);
    expect(defaultModeFor(md({ size: WYSIWYG_LIMIT + 1 }), settings)).toBe('edit');
    expect(defaultModeFor(md({ size: EDIT_LIMIT + 1 }), settings)).toBe('view');
    expect(sanitize(mode, md({ size: WYSIWYG_LIMIT, readonly: true }))).toBe(mode);
    expect(sanitize(mode, md({ size: WYSIWYG_LIMIT + 1 }))).toBe('edit');
    expect(sanitize(mode, md({ size: EDIT_LIMIT }))).toBe('edit');
    expect(sanitize(mode, md({ size: EDIT_LIMIT + 1 }))).toBe(preference === 'source' ? null : 'view');
    expect(sanitize(mode, code())).toBe(preference === 'source' ? 'edit' : null);
  });

  it('uses file eligibility for both rendered mode menus', () => {
    expect(menuWysiwygEligible('Markdown', undefined)).toBe(true);
    expect(menuWysiwygEligible('TypeScript', undefined)).toBe(false);
    expect(menuWysiwygEligible(null, 0)).toBe(false);
    for (const size of [0, WYSIWYG_LIMIT, WYSIWYG_LIMIT + 1, EDIT_LIMIT]) {
      expect(menuWysiwygEligible('Markdown', size)).toBe(wysiwygEligibleFile(md({ size })));
    }
  });
});

describe('legacy settings migration', () => {
  // 两条偏好各自带迁移标记；全新安装/老配置都先落到渲染预览 + 柔和表头。
  const preview = { mdDefaultMode: 'preview', mdDefaultModeMigrated: true, mdTableHeaderDark: false, mdTableHeaderDarkMigrated: true };

  it('fresh install: the preview applies in memory and nothing is written to disk for it', () => {
    expect(migrateLegacySettings({})).toEqual({ settings: preview, shouldPersist: false });
  });

  it.each(['source', 'ir', 'preview', 'split', undefined])('config without the markers (%s): back to the preview, persisted once', value => {
    const raw = value === undefined ? { theme: 'paper', fontSize: 12 } : { theme: 'paper', fontSize: 12, mdDefaultMode: value };
    expect(migrateLegacySettings(raw)).toEqual({ settings: preview, shouldPersist: true });
  });

  it.each(['source', 'ir', 'preview'] as const)('migrated config keeps the chosen mode (%s) and is never rewritten', mode => {
    const raw = { mdDefaultMode: mode, mdDefaultModeMigrated: true, mdTableHeaderDark: true, mdTableHeaderDarkMigrated: true };
    expect(migrateLegacySettings(raw)).toEqual({ settings: { ...raw }, shouldPersist: false });
  });

  it('migrated config holding an invalid value is normalised to the preview and persisted', () => {
    const raw = { mdDefaultMode: 'split', mdDefaultModeMigrated: true, mdTableHeaderDark: false, mdTableHeaderDarkMigrated: true };
    expect(migrateLegacySettings(raw)).toEqual({ settings: preview, shouldPersist: true });
  });

  it('is idempotent and side-effect free: migrating the result again changes nothing', () => {
    const raw = { mdDefaultMode: 'source', theme: 'paper' };
    const once = migrateLegacySettings(raw);
    expect(migrateLegacySettings(once.settings as Record<string, unknown>)).toEqual({ settings: once.settings, shouldPersist: false });
    expect(raw).toEqual({ mdDefaultMode: 'source', theme: 'paper' });
  });
});

describe('table header preference migration', () => {
  const modeMigrated = { mdDefaultMode: 'preview', mdDefaultModeMigrated: true };
  const tableMigrated = { mdTableHeaderDark: false, mdTableHeaderDarkMigrated: true };

  it.each([
    ['missing', {}],
    ['previously enabled', { mdTableHeaderDark: true }],
    ['previously disabled', { mdTableHeaderDark: false }],
  ])('config without the table marker (%s) switches to the soft header exactly once', (_label, extra) => {
    expect(migrateLegacySettings({ ...modeMigrated, ...extra }))
      .toEqual({ settings: { ...modeMigrated, ...tableMigrated }, shouldPersist: true });
  });

  it.each([true, false])('migrated config preserves the user table choice (%s) and never rewrites it', dark => {
    const raw = { ...modeMigrated, mdTableHeaderDark: dark, mdTableHeaderDarkMigrated: true };
    expect(migrateLegacySettings(raw)).toEqual({ settings: { ...raw }, shouldPersist: false });
  });

  it('migrated config with a missing value normalises to the soft header in memory only', () => {
    expect(migrateLegacySettings({ ...modeMigrated, mdTableHeaderDarkMigrated: true }))
      .toEqual({ settings: { ...modeMigrated, ...tableMigrated }, shouldPersist: false });
  });

  it('migrated config holding an illegal value is normalised to the soft header and persisted', () => {
    expect(migrateLegacySettings({ ...modeMigrated, mdTableHeaderDark: 'yes' as never, mdTableHeaderDarkMigrated: true }))
      .toEqual({ settings: { ...modeMigrated, ...tableMigrated }, shouldPersist: true });
  });

  it('migrates the table preference on its own without touching an already migrated mode', () => {
    const result = migrateLegacySettings({ mdDefaultMode: 'source', mdDefaultModeMigrated: true, mdTableHeaderDark: true });
    expect(result.settings.mdDefaultMode).toBe('source');
    expect(result.settings).toMatchObject(tableMigrated);
    expect(result.shouldPersist).toBe(true);
  });

  it('is idempotent: migrating the migrated table configuration changes nothing', () => {
    const once = migrateLegacySettings({ ...modeMigrated, mdTableHeaderDark: true });
    expect(migrateLegacySettings(once.settings as Record<string, unknown>)).toEqual({ settings: once.settings, shouldPersist: false });
  });
});

describe('lineBatchAllowed', () => {
  it('protects Markdown and structured files', () => {
    for (const language of ['Markdown', 'JSON', 'XML', 'CSV', 'TSV']) expect(lineBatchAllowed(language)).toBe(false);
  });
  it('keeps the batch actions available for text, code, and logs', () => {
    for (const language of [null, 'TypeScript', 'Log']) expect(lineBatchAllowed(language)).toBe(true);
  });
});
