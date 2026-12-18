// 前后端 IPC 命令对账：前端每个按字面量调用的命令，都必须在 Rust 的 generate_handler! 里真实注册。
// 命令名是字符串，类型系统管不到：日志插件被自管日志器取代后，前端仍在调用插件命令，
// 启动失败诊断静默丢失了整整一个版本。这道静态契约兜住同类问题。
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..');

function listTsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return listTsFiles(full);
    return /\.ts$/.test(entry.name) && !/\.d\.ts$/.test(entry.name) ? [full] : [];
  });
}

/** 前端按字面量调用的命令名：invoke('name', …)，泛型实参不计 */
function frontendCommandNames(): Set<string> {
  const names = new Set<string>();
  for (const file of listTsFiles(join(ROOT, 'src'))) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/\binvoke\b[^(]*?\(\s*['"`]([\w:|.-]+)['"`]/g)) names.add(match[1] ?? '');
  }
  return names;
}

/** Rust 侧注册的命令名：generate_handler![…] 每一项的末段 */
function registeredCommandNames(): Set<string> {
  const lib = readFileSync(join(ROOT, 'src-tauri/src/lib.rs'), 'utf8');
  const block = /generate_handler!\[(.*?)\]\)/s.exec(lib)?.[1] ?? '';
  return new Set(
    block
      .split(',')
      .map(entry => entry.trim().split('::').pop() ?? '')
      .filter(Boolean),
  );
}

describe('前后端 IPC 命令对账', () => {
  it('前端按字面量调用的每个命令都在 Rust 侧真实注册', () => {
    const registered = registeredCommandNames();
    expect(registered.size, '注册清单解析失败时不得静默通过').toBeGreaterThan(50);
    const orphaned = [...frontendCommandNames()].filter(name => !registered.has(name));
    expect(orphaned).toEqual([]);
  });
});
