import assert from 'node:assert/strict';
import { test } from 'vitest';
import { compareColdOpens, observeGuardedOpen } from './measure-md-cold-open.mjs';

function evidence() {
  const row = (profile: string, product: string, interactiveMs: number) => ({
    protocol: 'markdown-cold-open-v3', host: 'machine', instrument: 'same', bytes: 27902, followupMs: 4200,
    fixture: 'sample', profile, product, exe: product, mode: 'fast-dev',
    viewport: [1280, 832], drawMs: interactiveMs, frameMs: interactiveMs - 5,
    interactiveMs, mountMs: interactiveMs - 20, observedMs: 300, late: false, guardMs: 2800,
    codeBlocks: 22, tables: 6, longTasks: [] as Array<{ start: number; duration: number }>, covered: false,
  });
  return [
    [row('a', 'old', 1800), row('b', 'new', 1200)],
    [row('c', 'old', 2200), row('d', 'new', 1400)],
  ];
}

test('首帧计时与主机保护独立，所有样本参与均值，改善恰好 35% 通过', () => {
  const pairs = evidence();
  pairs[0][0].guardMs = 4000;
  const report = compareColdOpens(pairs);
  assert.equal(report.oldMs, 2000);
  assert.equal(report.newMs, 1300);
  assert.equal(report.verdict, true);
  pairs[1][1].interactiveMs += 1;
  assert.equal(compareColdOpens(pairs).verdict, false);
});

test('保护后读到正文的墙钟降幅再大也不能代替独立上屏门槛，双计时必须成对齐全', () => {
  const pairs = evidence().map(pair => pair.map((row, i) => ({
    ...row, guardMs: i ? 1500 : 3000, firstColdOpenWallMs: i ? 1600 : 3200,
  })));
  pairs[0][1].interactiveMs = 1300;
  const result = compareColdOpens(pairs);
  assert.deepEqual(result.guardedWall, { oldMs: 3200, newMs: 1600, dropPercent: 50 });
  assert.deepEqual(result.guard, { oldMs: 3000, newMs: 1500 });
  assert.equal(result.verdict, false);
  for (const value of [undefined, NaN, 1499]) {
    Object.assign(pairs[0][1], { firstColdOpenWallMs: value });
    assert.throws(() => compareColdOpens(pairs), /incompatible/);
  }
});

test('墙钟取值等两次保护完成后再连接、开启页面观测和查询代码块及表格，查询失败也关闭连接', async () => {
  const calls: string[] = [];
  const cdp = {
    send: async (method: string) => { calls.push(method); },
    close: () => { calls.push('close'); },
  };
  const gate = {
    waitTargets: async () => { calls.push('guard'); return { id: 'first', webSocketDebuggerUrl: 'page' }; },
    connectCDP: async (url: string) => { calls.push(url); return cdp; },
    waitFor: async (connection: typeof cdp, expr: string) => {
      assert.equal(connection, cdp);
      assert.match(expr, /\.md-code-node.*&&.*\.md-prose table/);
      calls.push('read');
    },
    INIT_OBSERVERS: '',
  };
  const sample = await observeGuardedOpen(gate, Date.now());
  assert.equal(sample.pageId, 'first');
  assert.ok(sample.firstColdOpenWallMs >= sample.guardMs);
  assert.deepEqual(calls, ['guard', 'page', 'Page.enable', 'Runtime.enable', 'Page.addScriptToEvaluateOnNewDocument', 'read', 'close']);
  calls.length = 0;
  gate.waitFor = async () => { throw new Error('missing document'); };
  await assert.rejects(observeGuardedOpen(gate, Date.now()), /missing document/);
  assert.equal(calls.at(-1), 'close');
});

test('计时达到目标仍需无阻挡、无超过 100 毫秒的长任务', () => {
  const pairs = evidence();
  pairs[0][1].covered = true;
  pairs[1][1].longTasks.push({ start: 1500, duration: 101 });
  const report = compareColdOpens(pairs);
  assert.equal(report.verdict, false);
  assert.equal(report.failures.length, 2);
});

test('缺配对、迟挂观察器、重复配置、混合构建或不同语料均不能出具通过结论', () => {
  assert.throws(() => compareColdOpens(evidence().slice(0, 1)), /Missing paired/);
  for (const change of [
    { viewport: [1280, 803] }, { drawMs: 0 }, { drawMs: 1379 }, { drawMs: 1450 }, { frameMs: undefined },
    { host: 'another' }, { instrument: 'changed' }, { bytes: 1024 }, { followupMs: 3999 },
    { profile: 'a' }, { late: true }, { observedMs: 2000 }, { guardMs: 0 }, { mode: 'embedded' },
    { fixture: 'other' }, { product: 'other' }, { exe: 'other' }, { codeBlocks: 19 }, { tables: 4 },
    { interactiveMs: NaN }, { longTasks: undefined },
  ]) {
    const pairs = evidence();
    Object.assign(pairs[1][1], change);
    assert.throws(() => compareColdOpens(pairs), /incompatible/);
  }
});
