import { describe, expect, it } from 'vitest';
import {
  CODE_LANGUAGE_CATALOG,
  canonicalCodeLanguage,
  filterCodeLanguages,
  type CodeLanguageEntry,
} from './code-language-catalog';

const idsOf = (entries: readonly CodeLanguageEntry[]) => entries.map(entry => entry.id);

describe('语言候选目录', () => {
  it('收录不少于 50 种语言且规范 id 非空、小写、唯一', () => {
    expect(CODE_LANGUAGE_CATALOG.length).toBeGreaterThanOrEqual(50);
    const seen = new Set<string>();
    for (const entry of CODE_LANGUAGE_CATALOG) {
      expect(entry.id).not.toBe('');
      expect(entry.id).toBe(entry.id.toLowerCase());
      expect(entry.id).toMatch(/^[a-z0-9][a-z0-9.+#-]*$/);
      expect(entry.label.trim()).not.toBe('');
      expect(seen.has(entry.id)).toBe(false);
      seen.add(entry.id);
    }
  });

  it('别名全小写去重且不与其他条目冲突', () => {
    for (const entry of CODE_LANGUAGE_CATALOG) {
      expect(new Set(entry.aliases).size).toBe(entry.aliases.length);
      for (const alias of entry.aliases) {
        expect(alias).toBe(alias.toLowerCase());
        expect(alias.trim()).not.toBe('');
        for (const other of CODE_LANGUAGE_CATALOG) {
          if (other === entry) continue;
          expect(other.id).not.toBe(alias);
          expect(other.aliases).not.toContain(alias);
        }
      }
    }
  });

  it.each([
    ['py', 'python'],
    ['js', 'javascript'],
    ['ts', 'typescript'],
    ['sh', 'bash'],
    ['yml', 'yaml'],
    ['dock', 'dockerfile'],
    ['cpp', 'cpp'],
    ['plain', 'plaintext'],
  ])('输入 %s 时 %s 排在第一', (query, id) => {
    expect(filterCodeLanguages(query)[0]?.id).toBe(id);
  });

  it('精确命中排在主名前缀命中之前', () => {
    expect(idsOf(filterCodeLanguages('cs')).slice(0, 2)).toEqual(['csharp', 'css']);
    expect(idsOf(filterCodeLanguages('ts')).slice(0, 2)).toEqual(['typescript', 'tsx']);
  });

  it('前缀命中排在子串命中之前', () => {
    const result = idsOf(filterCodeLanguages('el'));
    expect(result[0]).toBe('elixir');
    expect(result.indexOf('haskell')).toBeGreaterThan(0);
    expect(result.indexOf('svelte')).toBeGreaterThan(result.indexOf('elixir'));
  });

  it('匹配大小写不敏感', () => {
    expect(filterCodeLanguages('PY')[0]?.id).toBe('python');
    expect(filterCodeLanguages('TypeScript')[0]?.id).toBe('typescript');
    expect(filterCodeLanguages('  YML  ')[0]?.id).toBe('yaml');
  });

  it('空输入先返回常见语言且数量不超过上限', () => {
    const defaults = filterCodeLanguages('');
    expect(defaults.length).toBeLessThanOrEqual(12);
    expect(defaults.every(entry => entry.popular)).toBe(true);
    expect(idsOf(filterCodeLanguages('   '))).toEqual(idsOf(defaults));
    expect(filterCodeLanguages('', 5)).toHaveLength(5);
  });

  it('无匹配时返回空数组', () => {
    expect(filterCodeLanguages('zzzz')).toEqual([]);
    expect(filterCodeLanguages('这不是语言')).toEqual([]);
  });
});

describe('canonicalCodeLanguage', () => {
  it('每个规范 id 都归一为自身', () => {
    for (const entry of CODE_LANGUAGE_CATALOG) {
      expect(canonicalCodeLanguage(entry.id)).toBe(entry.id);
    }
  });

  it('按别名归一为规范 id', () => {
    expect(canonicalCodeLanguage('PY')).toBe('python');
    expect(canonicalCodeLanguage('  JS  ')).toBe('javascript');
    expect(canonicalCodeLanguage('c++')).toBe('cpp');
    expect(canonicalCodeLanguage('Dock')).toBe('dockerfile');
  });

  it('未知语言与空输入返回 null', () => {
    expect(canonicalCodeLanguage('zzz')).toBeNull();
    expect(canonicalCodeLanguage('   ')).toBeNull();
  });
});
