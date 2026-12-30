import { describe, expect, it } from 'vitest';
import fs from 'node:fs';

const workflow = fs.readFileSync('.github/workflows/ci.yml', 'utf8');

describe('CI validation tiers contract', () => {
  it('runs the complete frontend suite once on PR and retains the full matrix elsewhere', () => {
    expect(workflow).toContain("if: matrix.os == 'ubuntu-latest' || github.event_name != 'pull_request'");
    expect(workflow).toContain('os: [ubuntu-latest, windows-latest, macos-latest]');
    expect(workflow).toContain('CI validation tier: $tier');
  });

  it('keeps explicit type, build, smoke, Rust, and manifest checks', () => {
    expect(workflow).toContain('npm run typecheck');
    expect(workflow).toContain('npm run build');
    expect(workflow).toContain('node tests/gates/script-test-manifest.mjs');
    expect(workflow).toContain('cargo test --manifest-path src-tauri/Cargo.toml');
    expect(workflow).not.toContain('npx tsc -p tsconfig.node.json --noEmit');
  });
});
