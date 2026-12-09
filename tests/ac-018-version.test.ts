// FR-048 / T078：工程版本与发布静态回退必须同源。具体目标版本由规格与所有者放行决定；
// 本测试长期锁定一致性，避免只改 package.json 而遗漏 Cargo、Tauri、锁文件或官网回退。
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

describe('工程版本同步', () => {
  it('npm / Cargo / Tauri / 锁文件与官网静态回退一致', () => {
    const pkg = json('package.json');
    const lock = json('package-lock.json');
    const tauri = json('src-tauri/tauri.conf.json');
    const cargo = readFileSync('src-tauri/Cargo.toml', 'utf8');
    const cargoLock = readFileSync('src-tauri/Cargo.lock', 'utf8');
    const website = readFileSync('website/index.html', 'utf8');
    const cargoVersion = /^\[package\][\s\S]*?^version = "([^"]+)"/m.exec(cargo)?.[1];
    const lockedCargoVersion = /\[\[package\]\]\nname = "ziedit"\nversion = "([^"]+)"/.exec(cargoLock)?.[1];
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[''].version).toBe(pkg.version);
    expect(cargoVersion).toBe(pkg.version);
    expect(lockedCargoVersion).toBe(pkg.version);
    expect(tauri.version).toBe(pkg.version);
    const fallbacks = [...website.matchAll(/<span class="version">v([^<]+)<\/span>/g)].map(match => match[1]);
    expect(fallbacks.length).toBeGreaterThan(0);
    expect(fallbacks).toEqual(Array(fallbacks.length).fill(pkg.version));
  });
});
