// 共享量具 fast-dev 静态托管的契约（纯函数 + 源码契约；不绑端口、不起进程）。
// 背景（2026-11-30 实证）：run-impacted.mjs 为了清理陈旧 profile 动态导入了量具，fast-dev 静态服务于是落在了运行器
// 自己的进程里；它随后用 spawnSync 跑每个门禁——同步子进程运行期间事件循环停摆，服务永远不应答，而门禁子进程见
// 端口已被占用就直接复用。结果：凡经运行器启动的门禁，应用都取不到前端资源，页面导航挂起、启动文档永远成不了标签，
// 以挂载超时告负；同一门禁直接运行则正常（ruler-rail 直接运行 30/30，经运行器 10 秒等不到标签）。
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { hostsFastDevDistServer, assertDistServerServes, FAST_DEV_PORT } from './gate-lib.mjs';

const gatesDir = fileURLToPath(new URL('.', import.meta.url));
const source = readFileSync(new URL('./gate-lib.mjs', import.meta.url), 'utf8');
const ensureHead = () => source.slice(source.indexOf('async function ensureFastDevDistServer() {')).split(/\r?\n/).slice(1, 4);
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

describe('fast-dev 静态托管：只有启动应用的门禁进程托管，端口被占时占用者必须就是本仓库的前端', () => {
  it('门禁脚本、探针、临时脚本都托管；用同步子进程驱动门禁的运行器、不启动应用的工具不托管', () => {
    const dir = 'E:/x/tests/gates/';
    // 被测函数使用宿主平台的 path.basename：入口路径的分隔符也应按宿主构造。
    const nativeDir = process.platform === 'win32' ? 'C:\\a\\b' : '/a/b';
    for (const name of ['gate-ruler-rail.mjs', 'gate-md-navigation.mjs', 't054-probe.mjs', 'poc-webview2-clipboard.mjs']) {
      expect(hostsFastDevDistServer(dir + name, {}), name).toBe(true);
    }
    expect(hostsFastDevDistServer(undefined, {})).toBe(true); // node -e 一类临时脚本
    // 同步运行器：门禁子进程各自托管
    for (const runner of ['prepare-gate-build.mjs', 'run-impacted.mjs', 'run-release-native.mjs']) {
      expect(hostsFastDevDistServer(dir + runner, {}), runner).toBe(false);
      expect(hostsFastDevDistServer(path.join(nativeDir, runner), {}), runner + ' (native path)').toBe(false);
      expect(hostsFastDevDistServer(dir + runner.toUpperCase(), {}), runner + ' (letter case, Windows is case-insensitive)').toBe(false);
    }
    // 只借用常量或连接函数、从不启动应用的工具：不占端口，也不受端口占用牵连
    for (const tool of ['gen-corpus.mjs', 'gen-39.mjs', 'gen-md-surfaces-corpus.mjs']) {
      expect(hostsFastDevDistServer(dir + tool, {}), tool).toBe(false);
    }
    expect(hostsFastDevDistServer('E:/x/scripts/capture-website-assets.mjs', {})).toBe(false);
    // 异步运行器（run-all / run-md-matrix）父进程托管、子门禁复用：照常托管
    expect(hostsFastDevDistServer(dir + 'run-all.mjs', {})).toBe(true);
    expect(hostsFastDevDistServer(dir + 'run-md-matrix.mjs', {})).toBe(true);
  });

  it('vitest 进程不托管：占住回环端口后，并行运行的原生门禁会复用这份服务，测试进程一退出门禁就取不到前端资源', () => {
    expect(hostsFastDevDistServer('E:/x/tests/gates/gate-ruler-rail.mjs', { VITEST: 'true' })).toBe(false);
  });

  it('行为侧：vitest 进程导入量具之后回环端口仍可绑定（本机正有原生门禁占着端口时无从区分，跳过）', async ctx => {
    const bindable = () => new Promise<boolean>(resolve => {
      const probe = createServer();
      probe.once('error', () => resolve(false));
      probe.listen(FAST_DEV_PORT, '127.0.0.1', () => probe.close(() => resolve(true)));
    });
    if (!(await bindable())) { ctx.skip(); return; }
    expect(FAST_DEV_PORT).toBe(18431);
    expect(await bindable()).toBe(true);
  });

  it('ensureFastDevDistServer 的第一句就是这条守卫（先于读清单、建服务）', () => {
    expect(ensureHead()[0]).toBe('  if (!hostsFastDevDistServer()) return;');
  });

  it('目录扫描：tests/gates 下凡导入量具、又用同步子进程、自己却不启动应用的脚本都是运行器，必须已登记为不托管', () => {
    const runners: string[] = [];
    for (const name of readdirSync(gatesDir).filter(file => file.endsWith('.mjs'))) {
      const text = readFileSync(path.join(gatesDir, name), 'utf8');
      if (!text.includes('gate-lib.mjs')) continue;
      const drivesChildrenSynchronously = /\bspawnSync\(/.test(text);
      const launchesTheAppItself = /spawn\(\s*EXE\b/.test(text);
      if (drivesChildrenSynchronously && !launchesTheAppItself) runners.push(name);
    }
    expect(runners.sort()).toEqual(['prepare-gate-build.mjs', 'run-impacted.mjs', 'run-release-native.mjs']);
    for (const name of runners) expect(hostsFastDevDistServer(path.join(gatesDir, name), {}), name).toBe(false);
  });

  it('端口已被占用时核对占用者：应答且 /index.html 与本仓库构建逐字节一致才继续，否则立即带着原因失败', async () => {
    const html = '<!doctype html><title>this checkout</title>';
    const hash = sha256(html);
    const serve = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch;
    const ok = vi.fn(serve(html));
    await expect(assertDistServerServes('http://127.0.0.1:18431', { fetchImpl: ok, expectedHash: hash })).resolves.toBeUndefined();
    expect(String(ok.mock.calls[0]![0])).toBe('http://127.0.0.1:18431/index.html');
    // 另一个检出 / 过期进程留下的服务：应答 200，但内容不是这份构建
    await expect(assertDistServerServes('http://127.0.0.1:18431', { fetchImpl: serve('<!doctype html><title>other checkout</title>'), expectedHash: hash }))
      .rejects.toThrow(/不是本仓库当前构建的前端/);
    await expect(assertDistServerServes('http://127.0.0.1:18431', { fetchImpl: serve('', 404), expectedHash: hash })).rejects.toThrow(/HTTP 404/);
    const cause = Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error('timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) });
    await expect(assertDistServerServes('http://127.0.0.1:18431', { fetchImpl: (async () => { throw cause; }) as unknown as typeof fetch, expectedHash: hash }))
      .rejects.toThrow(/已被占用但不应答.*UND_ERR_CONNECT_TIMEOUT/);
    // 应答了头却读不完正文（服务在读取途中停摆）：同样带着这句原因失败，不裸抛超时错误
    const stalled = { status: 200, arrayBuffer: async () => { throw Object.assign(new Error('read timed out'), { name: 'TimeoutError' }); } } as unknown as Response;
    await expect(assertDistServerServes('http://127.0.0.1:18431', { fetchImpl: (async () => stalled) as unknown as typeof fetch, expectedHash: hash }))
      .rejects.toThrow(/已被占用但不应答（TimeoutError）/);
  });

  it('托管函数在端口被占（EADDRINUSE）的分支上调用这项核对', () => {
    const body = source.slice(source.indexOf('async function ensureFastDevDistServer() {'), source.indexOf('\nawait ensureFastDevDistServer();'));
    expect(body).toMatch(/err\.code === 'EADDRINUSE'\) resolve\(false\)/);
    expect(body).toMatch(/if \(!hosting\) await assertDistServerServes\(`http:\/\/127\.0\.0\.1:\$\{FAST_DEV_PORT\}`\);/);
  });
});
