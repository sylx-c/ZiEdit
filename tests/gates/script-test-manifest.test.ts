import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertScriptTestManifest, discoverScriptTests } from './script-test-manifest.mjs';

describe('script test manifest', () => {
  it('discovers every scripts/*.test.mjs file in sorted order', () => {
    const manifest = assertScriptTestManifest();
    expect(manifest.paths).toEqual([...manifest.paths].sort((a, b) => a.localeCompare(b)));
    expect(manifest.paths).toContain('scripts/verify-native-license-inputs.test.mjs');
  });

  it('tracks added, renamed, and deleted script tests in a fixture without touching nested or non-test files', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ziedit-script-manifest-'));
    try {
      const scripts = path.join(root, 'scripts');
      fs.mkdirSync(path.join(scripts, 'nested'), { recursive: true });
      const write = (name: string) => fs.writeFileSync(path.join(scripts, name), '');
      write('z-late.test.mjs');
      write('a-early.test.mjs');
      write('helper.mjs');
      write('notes.txt');
      fs.writeFileSync(path.join(scripts, 'nested', 'deep.test.mjs'), '');
      expect(discoverScriptTests(root).paths).toEqual(['scripts/a-early.test.mjs', 'scripts/z-late.test.mjs']);

      // rename in place: the inventory follows the new name; delete: it disappears
      fs.renameSync(path.join(scripts, 'z-late.test.mjs'), path.join(scripts, 'm-middle.test.mjs'));
      expect(discoverScriptTests(root).paths).toEqual(['scripts/a-early.test.mjs', 'scripts/m-middle.test.mjs']);
      fs.unlinkSync(path.join(scripts, 'a-early.test.mjs'));
      expect(discoverScriptTests(root)).toMatchObject({ paths: ['scripts/m-middle.test.mjs'], parityStatus: 'matched', source: 'dynamic-discovery' });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports an unreadable inventory instead of silently passing', () => {
    const missing = path.join(os.tmpdir(), 'ziedit-script-manifest-missing');
    fs.rmSync(missing, { recursive: true, force: true });
    expect(discoverScriptTests(missing).parityStatus).toBe('unreadable');
    expect(() => assertScriptTestManifest(missing)).toThrow(/unreadable/);
  });
});
