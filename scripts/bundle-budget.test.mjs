// bundle-budget.mjs 的解析与判定单测：口径来自 dist/index.html 的真实引用形态
//（module script 入口、modulepreload 清单、dist 根的 public 外联脚本、assets/ 下的语种词典分片）。
// 历史缺陷的防回归：/boot-header-layout.js 这类 dist 根脚本被错映射进 assets/；词典分片以
// assets/ 开头导致行首语种正则取不到语种；入口或词典缺失被静默按 0 处理。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { distRelativePath, entryUrl, measureBudgets, staticScriptUrls } from './bundle-budget.mjs';

const fixture = files => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ziedit-budget-'));
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
  return root;
};

const HTML = [
  '<link rel="icon" href="data:image/svg+xml,x">',
  '<script src="/boot-header-layout.js"></script>',
  '<script type="module" crossorigin src="/assets/index-abc.js"></script>',
  '<link rel="modulepreload" crossorigin href="/assets/preload-helper-1.js">',
  '<link rel="modulepreload" crossorigin href="./assets/i18n-1.js">',
  '<link rel="stylesheet" href="/assets/index-abc.css">',
].join('\n');

test('静态清单：script src 与 modulepreload href 都计入，CSS 与 data URL 不计入，等价路径去重', () => {
  const urls = staticScriptUrls(`${HTML}\n<link rel="modulepreload" href="/assets/preload-helper-1.js">`);
  assert.deepEqual(urls, [
    '/boot-header-layout.js',
    '/assets/index-abc.js',
    '/assets/preload-helper-1.js',
    './assets/i18n-1.js',
    '/assets/preload-helper-1.js',
  ]);
});

test('URL 解析以 index.html 所在目录为基：dist 根脚本与 assets 脚本解析到各自真实位置', () => {
  assert.equal(distRelativePath('/boot-header-layout.js'), 'boot-header-layout.js');
  assert.equal(distRelativePath('assets/x.js'), 'assets/x.js');
  assert.equal(distRelativePath('./assets/x.js'), 'assets/x.js');
  assert.equal(distRelativePath('/assets/x.js?v=2#f'), 'assets/x.js');
});

test('入口取 type=module 的 script src，不靠文件名猜测；没有 module script 返回 null', () => {
  assert.equal(entryUrl(HTML), '/assets/index-abc.js');
  assert.equal(entryUrl('<script src="/boot-header-layout.js"></script>'), null);
});

test('两个口径：静态总量、入口单包、各语言（静态 + 词典分片）分别核算', () => {
  const dist = fixture({
    'index.html': HTML,
    'boot-header-layout.js': 'x'.repeat(1000),
    'assets/index-abc.js': 'x'.repeat(5000),
    'assets/preload-helper-1.js': 'x'.repeat(2000),
    'assets/i18n-1.js': 'x'.repeat(3000),
    'assets/zh-CN-1.js': 'x'.repeat(4000),
    'assets/en-US-1.js': 'x'.repeat(6000),
  });
  const result = measureBudgets(dist);
  assert.deepEqual(result.errors, []);
  assert.equal(result.staticTotal, 1000 + 5000 + 2000 + 3000);
  assert.equal(result.entryBytes, 5000);
  assert.equal(result.dicts['zh-CN'].bytes, 4000);
  assert.equal(result.dicts['en-US'].bytes, 6000);
  assert.equal(result.bootTotals['zh-CN'], result.staticTotal + 4000);
  assert.equal(result.bootTotals['en-US'], result.staticTotal + 6000);
});

test('引用文件缺失、入口缺失、词典缺失都判失败，不得静默按 0 处理', () => {
  const dist = fixture({
    'index.html': `${HTML}\n<link rel="modulepreload" href="/assets/gone.js">`,
    'assets/index-abc.js': 'x',
  });
  const missing = measureBudgets(dist);
  assert.ok(missing.errors.some(e => e.includes('gone.js')), JSON.stringify(missing.errors));
  assert.ok(missing.errors.some(e => e.includes('zh-CN')));
  assert.ok(missing.errors.some(e => e.includes('en-US')));

  const noEntry = fixture({ 'index.html': '<script src="/boot-header-layout.js"></script>', 'boot-header-layout.js': 'x' });
  const noEntryResult = measureBudgets(noEntry);
  assert.ok(noEntryResult.errors.some(e => e.includes('type=module')));

  const noDict = fixture({ 'index.html': HTML, 'boot-header-layout.js': 'x', 'assets/index-abc.js': 'x' });
  const noDictResult = measureBudgets(noDict);
  assert.ok(noDictResult.errors.some(e => e.includes('zh-CN')));
  assert.ok(noDictResult.errors.some(e => e.includes('en-US')));
});

test('词典分片按文件名开头取语种（assets/ 前缀不参与语种匹配），且同语种只取一份', () => {
  const dist = fixture({
    'index.html': HTML,
    'boot-header-layout.js': 'x',
    'assets/index-abc.js': 'x',
    'assets/preload-helper-1.js': 'x',
    'assets/i18n-1.js': 'x',
    'assets/zh-CN-1.js': 'x',
    'assets/en-US-1.js': 'x',
    'assets/zh-CN-extra.js': 'x',
  });
  const result = measureBudgets(dist);
  assert.deepEqual(result.errors, []);
  assert.equal(Object.keys(result.dicts).length, 2);
  assert.match(result.dicts['zh-CN'].file, /zh-CN/);
});
