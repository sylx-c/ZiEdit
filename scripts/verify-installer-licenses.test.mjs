import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { invokedDirectly, userRestorePlan } from './verify-installer-licenses.mjs';

// The daily-directory reinstall step must be opt-in: no hard-coded default directory,
// and it only runs when ZIEDIT_USER_INSTALL_DIR is non-empty AND ZIEDIT_USER_RESTORE !== '0'.

test('verify-installer-licenses: importing the module does not execute the CLI (no Usage throw, no side effects)', () => {
  assert.equal(typeof userRestorePlan, 'function');
});

test('verify-installer-licenses: daily-directory reinstall is skipped when ZIEDIT_USER_INSTALL_DIR is absent', () => {
  const plan = userRestorePlan({});
  assert.equal(plan.restore, false, 'must not restore without an explicit directory');
  assert.equal(plan.userDir, null, 'must not fall back to a default directory');
  assert.match(plan.log, /skipped/, 'skip must be logged');
  assert.match(plan.log, /ZIEDIT_USER_INSTALL_DIR/, 'log must name the missing variable');
});

test('verify-installer-licenses: blank ZIEDIT_USER_INSTALL_DIR counts as absent', () => {
  for (const value of ['', '   ', '\t']) {
    const plan = userRestorePlan({ ZIEDIT_USER_INSTALL_DIR: value });
    assert.equal(plan.restore, false, JSON.stringify(value));
    assert.equal(plan.userDir, null, JSON.stringify(value));
    assert.match(plan.log, /skipped/);
  }
});

test('verify-installer-licenses: ZIEDIT_USER_RESTORE=0 opts out even when a directory is given', () => {
  const plan = userRestorePlan({ ZIEDIT_USER_INSTALL_DIR: 'X:\\Apps\\Example', ZIEDIT_USER_RESTORE: '0' });
  assert.equal(plan.restore, false);
  assert.equal(plan.userDir, 'X:\\Apps\\Example', 'the directory is still reported for the log');
  assert.match(plan.log, /skipped/);
  assert.match(plan.log, /ZIEDIT_USER_RESTORE=0/);
});

test('verify-installer-licenses: reinstall runs only with a non-empty directory and no opt-out', () => {
  for (const env of [
    { ZIEDIT_USER_INSTALL_DIR: 'X:\\Apps\\Example' },
    { ZIEDIT_USER_INSTALL_DIR: 'X:\\Apps\\Example', ZIEDIT_USER_RESTORE: '1' },
    { ZIEDIT_USER_INSTALL_DIR: ' X:\\Apps\\Example ' },
  ]) {
    const plan = userRestorePlan(env);
    assert.equal(plan.restore, true, JSON.stringify(env));
    assert.equal(plan.userDir, 'X:\\Apps\\Example', JSON.stringify(env));
    assert.match(plan.log, /X:\\Apps\\Example/, 'log must name the target directory');
  }
});

test('verify-installer-licenses: userRestorePlan reads process.env by default', () => {
  const savedDir = process.env.ZIEDIT_USER_INSTALL_DIR, savedRestore = process.env.ZIEDIT_USER_RESTORE;
  try {
    delete process.env.ZIEDIT_USER_INSTALL_DIR;
    delete process.env.ZIEDIT_USER_RESTORE;
    assert.equal(userRestorePlan().restore, false);
    process.env.ZIEDIT_USER_INSTALL_DIR = 'X:\\Apps\\Example';
    assert.equal(userRestorePlan().restore, true);
    process.env.ZIEDIT_USER_RESTORE = '0';
    assert.equal(userRestorePlan().restore, false);
  } finally {
    if (savedDir === undefined) delete process.env.ZIEDIT_USER_INSTALL_DIR; else process.env.ZIEDIT_USER_INSTALL_DIR = savedDir;
    if (savedRestore === undefined) delete process.env.ZIEDIT_USER_RESTORE; else process.env.ZIEDIT_USER_RESTORE = savedRestore;
  }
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
