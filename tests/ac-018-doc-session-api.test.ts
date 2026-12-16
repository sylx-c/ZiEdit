// US8 T067（文档状态收拢）回归锁：文档会话是唯一文档状态权威——保存 / 路由 / 状态栏只调用它的公开方法，不直改记录字段。
// 这是源码契约锁（仓库既有口径）：一旦有人绕过 DocumentSessionStore 的方法去读写 session.fields，这里红。
import { required } from './required';
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DocumentSessionStore } from '../src/shell/document-session';

const SHELL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'shell');
const shellModules = readdirSync(SHELL_DIR, { recursive: true }).map(String)
  .filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts') && f !== 'document-session.ts');

describe('文档状态收拢（T067）：只有 DocumentSessionStore 直改文档记录字段', () => {
  it('壳层其它模块不出现 session.fields.* 直读写', () => {
    for (const file of shellModules) {
      const src = readFileSync(join(SHELL_DIR, file), 'utf8');
      expect(src, `${file} 不得直读写 .fields.`).not.toMatch(/\.fields\.[A-Za-z]/);
    }
  });

  it('saveEpoch 只经 getSaveEpoch / bumpSaveEpoch：保存收口与改名是仅有的推进点', () => {
    // 通用字段访问器不再暴露 saveEpoch（避免任意处 +1）
    const store = new DocumentSessionStore() as unknown as Record<string, unknown>;
    expect(store.saveEpochs).toBeUndefined();
    expect(Object.hasOwn(store, 'saveEpochs')).toBe(false);
  });

  it('bumpSaveEpoch 单调递增，snapshot / getSaveEpoch 口径一致', () => {
    const store = new DocumentSessionStore();
    const path = 'E:\\doc\\a.md';
    expect(store.getSaveEpoch(path)).toBe(0);
    expect(store.snapshot(path).saveEpoch).toBe(0);
    expect(store.bumpSaveEpoch(path)).toBe(1);
    expect(store.bumpSaveEpoch(path)).toBe(2);
    expect(store.getSaveEpoch(path)).toBe(2);
    expect(store.snapshot(path).saveEpoch).toBe(2);
    store.rename(path, 'E:\\doc\\b.md');
    expect(store.getSaveEpoch('E:\\doc\\b.md')).toBe(2);
    expect(store.getSaveEpoch(path)).toBe(0);
  });

  it('已读基线：snapshot 给副本（外部改不动会话），loadedDiskBaselineOf 给本体（视图的 expectedDisk 与之同身份）', () => {
    const store = new DocumentSessionStore();
    const path = 'E:\\doc\\a.md';
    store.setLoadedDiskBaseline(path, { len: 10, modifiedMs: 100 });
    const copy = required(store.snapshot(path).loadedDiskBaseline);
    copy.len = 999;
    expect(store.snapshot(path).loadedDiskBaseline).toEqual({ len: 10, modifiedMs: 100 }); // 副本被改不影响会话
    const live = required(store.loadedDiskBaselineOf(path));
    expect(live).toBe(store.loadedDiskBaselineOf(path)); // 同一对象
    live.modifiedMs = 200; // 视图保存成功后就地推进自己的 expectedDisk（text-view/edit.ts 同口径）
    expect(store.snapshot(path).loadedDiskBaseline).toEqual({ len: 10, modifiedMs: 200 });
    expect(store.loadedDiskBaselineOf('E:\\doc\\missing.md')).toBeNull();
  });
});
