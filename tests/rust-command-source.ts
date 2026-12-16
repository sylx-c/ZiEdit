import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

export function rustCommandSource(name: 'compare' | 's3'): string {
  const dir = resolve('src-tauri/src/commands', name);
  return readdirSync(dir).filter(file => file.endsWith('.rs')).sort()
    .map(file => readFileSync(resolve(dir, file), 'utf8')).join('\n');
}
