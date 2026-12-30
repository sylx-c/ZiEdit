import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TabState } from '../src/common/ipc';

describe('前后端 IPC 与持久化结构体契约对账', () => {
  it('TabState 全部持久化字段与 Rust commands::TabState 严格对齐', () => {
    const rustMod = readFileSync(resolve(process.cwd(), 'src-tauri/src/commands/mod.rs'), 'utf8');
    const tabStructMatch = /pub struct TabState \{([\s\S]*?)\n\}/.exec(rustMod);
    expect(tabStructMatch).not.toBeNull();
    const rustTabStruct = tabStructMatch?.[1] ?? '';
    const persistedKeys: Array<keyof TabState> = [
      'path',
      'route',
      'routeLocked',
      'language',
      'scroll',
      'mdMode',
      'wrap',
      'draftSealId',
      'draftContent',
    ];
    const camelToSnake = (key: string) => key.replace(/[A-Z]/g, ch => `_${ch.toLowerCase()}`);
    for (const key of persistedKeys) {
      expect(rustTabStruct, `Rust TabState 缺少字段 ${camelToSnake(key)}`).toContain(`pub ${camelToSnake(key)}:`);
    }
  });
});
