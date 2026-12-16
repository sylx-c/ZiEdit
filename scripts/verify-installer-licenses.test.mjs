import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { invokedDirectly } from './verify-installer-licenses.mjs';

test('verify-installer-licenses: importing the module does not execute the CLI (no Usage throw, no side effects)', () => {
  assert.equal(typeof invokedDirectly, 'function');
});

test('verify-installer-licenses: the direct-run guard recognises this module through path detours and (Windows) letter case — a missed match would exit 0 without verifying anything', () => {
  const self = fileURLToPath(import.meta.url).replace(/verify-installer-licenses\.test\.mjs$/, 'verify-installer-licenses.mjs');
  const moduleUrl = pathToFileURL(self).href;
  // 入口就是本模块：经 `..` 绕行的写法也算（比较的是真实路径）
  const detour = path.join(path.dirname(self), '..', path.basename(path.dirname(self)), path.basename(self));
  assert.equal(invokedDirectly(self, moduleUrl, process.platform), true);
  assert.equal(invokedDirectly(detour, moduleUrl, process.platform), true, 'a path detour must still count as a direct run');
  // 不是本模块（被别的脚本 import）、没有入口、入口不存在：都不算
  assert.equal(invokedDirectly(fileURLToPath(import.meta.url), moduleUrl, process.platform), false);
  assert.equal(invokedDirectly(undefined, moduleUrl, process.platform), false);
  assert.equal(invokedDirectly(path.join(os.tmpdir(), 'no-such-entry.mjs'), moduleUrl, process.platform), false);
  // Windows 不分大小写：盘符或目录大小写不同也是同一个入口（只在不分大小写的文件系统上演示）
  const flipped = self.toUpperCase() === self ? self.toLowerCase() : self.toUpperCase();
  if (fs.existsSync(flipped)) assert.equal(invokedDirectly(flipped, moduleUrl, 'win32'), true, 'letter case must not hide a direct run');
  // 脚本入口处用的是这项判定，不再手写路径相等
  const source = fs.readFileSync(self, 'utf8');
  assert.match(source, /if\(invokedDirectly\(process\.argv\[1\], import\.meta\.url\)\)main\(\);/);
  assert.doesNotMatch(source, /path\.resolve\(process\.argv\[1\]\)===fileURLToPath/);
});

test('verify-installer-licenses: script source contains no hard-coded personal install directory', () => {
  const source = fs.readFileSync(new URL('./verify-installer-licenses.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /Program Files(?:\\\\|\\)ZiEdit/, 'no "…\\Program Files\\ZiEdit" default may remain');
  assert.doesNotMatch(source, /['"`][A-Za-z]:(?:\\\\|\\)/, 'no absolute drive-letter path literal may remain');
});
