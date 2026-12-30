import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { cleanupPlan, failedNotification, makeRefExists, main, matchingRefsEndpoint } from './cleanup-ci-failures.mjs';

const run = (id, number, conclusion, extra = {}) => ({
  id, run_number: number, name: 'ci', head_branch: 'main', status: 'completed', conclusion, event: 'push', run_attempt: 1, html_url: `https://example.test/runs/${id}`, ...extra,
});
const note = (id, branch, extra = {}) => ({
  id: String(id), reason: 'ci_activity', repository: { full_name: 'o/r' }, subject: { title: `ci workflow run failed for ${branch} branch` }, ...extra,
});
const planFor = (runs, notifications = [], refExists = () => true) => cleanupPlan(runs, notifications, 'o/r', refExists);

test('源码红线：cleanup-ci-failures.mjs 不得包含任何删除 GitHub Actions Workflow Run 的代码', () => {
  const source = fs.readFileSync(new URL('./cleanup-ci-failures.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /DELETE[^\n]*actions\/runs/i, '禁止出现 DELETE .../actions/runs/...');
  assert.doesNotMatch(source, /actions\/runs\/\$\{/i, '禁止拼接单条 actions/runs/{id} 端点做删除');
  assert.doesNotMatch(source, /\bdeleteRuns\b/, '禁止保留 deleteRuns 逻辑');
});

test('matching-refs 端点：分支名里的 / 保留为路径分隔符，#、%、空格与中文逐段编码，标签同样处理', () => {
  assert.equal(matchingRefsEndpoint('o/r', 'heads', 'main'), 'repos/o/r/git/matching-refs/heads/main');
  assert.equal(matchingRefsEndpoint('o/r', 'heads', 'feature/a'), 'repos/o/r/git/matching-refs/heads/feature/a');
  assert.equal(matchingRefsEndpoint('o/r', 'heads', 'feature/a#b'), 'repos/o/r/git/matching-refs/heads/feature/a%23b');
  assert.equal(matchingRefsEndpoint('o/r', 'heads', 'release/1.0%'), 'repos/o/r/git/matching-refs/heads/release/1.0%25');
  assert.equal(matchingRefsEndpoint('o/r', 'heads', 'my branch/x'), 'repos/o/r/git/matching-refs/heads/my%20branch/x');
  assert.equal(matchingRefsEndpoint('o/r', 'heads', 'feature/中文'), 'repos/o/r/git/matching-refs/heads/feature/%E4%B8%AD%E6%96%87');
  assert.equal(matchingRefsEndpoint('o/r', 'tags', 'v1.0.0'), 'repos/o/r/git/matching-refs/tags/v1.0.0');
  assert.equal(matchingRefsEndpoint('o/r', 'tags', '发布/1.0 #1'), 'repos/o/r/git/matching-refs/tags/%E5%8F%91%E5%B8%83/1.0%20%231');
  for (const ref of ['a#b', '100%', 'a b', '中文']) {
    const endpoint = matchingRefsEndpoint('o/r', 'heads', ref);
    assert.doesNotMatch(endpoint, /[#\s]/u, `${ref}：不得残留裸的 # 或空格`);
    assert.ok([...endpoint].every(ch => ch.charCodeAt(0) <= 127), `${ref}：不得残留非 ASCII 字符`);
    assert.doesNotMatch(endpoint, /%(?![0-9A-Fa-f]{2})/u, `${ref}：每个 % 后面必须跟两位十六进制`);
  }
});

test('refExists：按全名比对，main 不会把 main2 算成存在；分支查不到再查标签；分页结果逐页展开', () => {
  const calls = [];
  const refs = {
    'repos/o/r/git/matching-refs/heads/main': [{ ref: 'refs/heads/main2' }],
    'repos/o/r/git/matching-refs/tags/main': [],
    'repos/o/r/git/matching-refs/heads/feature/a%23b': [[{ ref: 'refs/heads/feature/a#b' }], [{ ref: 'refs/heads/feature/a#b-2' }]],
    'repos/o/r/git/matching-refs/heads/v1.0.0': [],
    'repos/o/r/git/matching-refs/tags/v1.0.0': [{ ref: 'refs/tags/v1.0.0' }],
  };
  const exists = makeRefExists((method, endpoint) => { calls.push(`${method} ${endpoint}`); return refs[endpoint]; }, 'o/r');
  assert.equal(exists('main'), false);
  assert.deepEqual(calls, ['GET repos/o/r/git/matching-refs/heads/main', 'GET repos/o/r/git/matching-refs/tags/main']);
  calls.length = 0;
  assert.equal(exists('feature/a#b'), true);
  assert.deepEqual(calls, ['GET repos/o/r/git/matching-refs/heads/feature/a%23b']);
  assert.equal(exists('v1.0.0'), true);
});

test('失败通知标题解析：普通与带重试次数两种，其余返回 null', () => {
  assert.deepEqual(failedNotification('ci workflow run failed for main branch'), { workflow: 'ci', branch: 'main' });
  assert.deepEqual(failedNotification('ci workflow run, Attempt #2 failed for feature/a branch'), { workflow: 'ci', branch: 'feature/a' });
  assert.equal(failedNotification('ci workflow succeeded for main branch'), null);
  assert.equal(failedNotification(''), null);
  assert.equal(failedNotification(undefined), null);
});

test('cleanupPlan：最新一次运行成功后，同组历史失败仅记入只读 supersededRuns，通知标记完成，kept 为空', () => {
  const plan = planFor([run(1, 10, 'failure'), run(2, 11, 'timed_out'), run(3, 12, 'success')], [note('30', 'main'), note('4', 'main')]);
  assert.equal(plan.mode, 'dry-run');
  assert.equal(plan.slug, 'o/r');
  assert.equal(plan.historyPreserved, true);
  assert.deepEqual(plan.supersededRuns.map(item => item.id), [1, 2]);
  assert.deepEqual(plan.supersededRuns[0], { id: 1, number: 10, workflow: 'ci', branch: 'main', conclusion: 'failure', attempt: 1, url: 'https://example.test/runs/1' });
  assert.deepEqual(plan.dismiss.map(item => item.id), ['4', '30']);
  assert.deepEqual(plan.kept, []);
});

test('cleanupPlan：被新推送取消的旧运行不算失败，没有失败就没有可汇总的项', () => {
  const plan = planFor([run(1, 10, 'cancelled'), run(2, 11, 'success', { run_attempt: 2 })], []);
  assert.deepEqual(plan.supersededRuns, []);
  assert.deepEqual(plan.kept, []);
});

test('cleanupPlan：最新一次运行仍失败或尚未结束时整组保留并点名，其失败通知一并留下', () => {
  const red = planFor([run(1, 10, 'failure'), run(2, 11, 'startup_failure')], [note('5', 'main'), note('6', 'other')]);
  assert.deepEqual(red.supersededRuns, []);
  assert.equal(red.kept.length, 1);
  assert.equal(red.kept[0].reason, '最新一次运行仍失败');
  assert.equal(red.kept[0].latest.id, 2);
  assert.deepEqual(red.kept[0].runs.map(item => item.id), [1, 2]);
  assert.deepEqual(red.kept[0].notifications.map(item => item.id), ['5']);
  assert.deepEqual(red.dismiss.map(item => item.id), ['6']);
  const running = planFor([run(1, 10, 'failure'), run(2, 11, null, { status: 'in_progress' })], [note('7', 'main')]);
  assert.equal(running.kept[0].reason, '最新一次运行尚未结束');
  assert.deepEqual(running.kept[0].runs.map(item => item.id), [1]);
  assert.deepEqual(running.kept[0].notifications.map(item => item.id), ['7']);
});

test('cleanupPlan：分支或标签已从远端删除时，历史失败仅记入只读汇总与通知标记完成（不删运行）', () => {
  const plan = planFor(
    [run(1, 10, 'failure', { head_branch: 'dead/branch' }), run(2, 11, 'failure', { head_branch: 'dead/branch' })],
    [note('8', 'dead/branch')], ref => ref !== 'dead/branch');
  assert.deepEqual(plan.supersededRuns.map(item => item.id), [1, 2]);
  assert.deepEqual(plan.kept, []);
  assert.deepEqual(plan.dismiss.map(item => item.id), ['8']);
  const kept = planFor([run(2, 11, 'failure', { head_branch: 'dead/branch' })], [], () => true);
  assert.deepEqual(kept.supersededRuns, []);
  assert.equal(kept.kept.length, 1);
  let asked = 0;
  const pr = planFor([run(2, 11, 'failure', { event: 'pull_request' })], [], () => { asked++; return false; });
  assert.equal(pr.kept.length, 1);
  assert.equal(asked, 0);
});

test('cleanupPlan：按工作流与分支分组，互不牵连；别的仓库、别的原因或不是失败通知的一律不理；空输入得到空计划', () => {
  const plan = planFor(
    [run(1, 10, 'failure'), run(2, 11, 'success'), run(3, 10, 'failure', { name: 'website' }), run(4, 11, 'failure', { name: 'website' })],
    [
      note('9', 'main', { subject: { title: 'website workflow run failed for main branch' } }),
      note('10', 'main', { repository: { full_name: 'someone/else' } }),
      note('11', 'main', { reason: 'subscribed' }),
      note('12', 'main', { subject: { title: 'ci workflow succeeded for main branch' } }),
    ],
  );
  assert.deepEqual(plan.supersededRuns.map(item => [item.id, item.workflow]), [[1, 'ci']]);
  assert.equal(plan.kept.length, 1);
  assert.equal(plan.kept[0].workflow, 'website');
  assert.deepEqual(plan.kept[0].notifications.map(item => item.id), ['9']);
  assert.deepEqual(plan.dismiss, []);
  assert.deepEqual(planFor([], []), { slug: 'o/r', mode: 'dry-run', historyPreserved: true, supersededRuns: [], dismiss: [], kept: [] });
});

test('main：试运行只读不改任何远端状态；含特殊字符的分支名经编码查询；仍红的分支让退出码为 1', () => {
  const calls = [];
  const special = 'feature/a#b 中文';
  const encoded = 'repos/o/r/git/matching-refs/heads/feature/a%23b%20%E4%B8%AD%E6%96%87';
  const pages = {
    [encoded]: [],
    'repos/o/r/git/matching-refs/tags/feature/a%23b%20%E4%B8%AD%E6%96%87': [],
    'repos/o/r/git/matching-refs/heads/red': [{ ref: 'refs/heads/red' }],
    'repos/o/r/actions/runs': [{ workflow_runs: [run(1, 10, 'failure', { head_branch: special }), run(3, 12, 'failure', { head_branch: special }), run(2, 11, 'failure', { head_branch: 'red' })] }],
    'notifications?all=true&is_done=false': [[note('20', special), note('21', 'red')]],
  };
  const gh = (...args) => {
    calls.push(args);
    if (args[0] === 'repo') return 'o/r\n';
    assert.equal(args[0], 'api');
    assert.ok(args.includes('--paginate') && args.includes('--slurp'), '读取必须分页聚合');
    const key = args.at(-1);
    assert.ok(key in pages, `未预期的请求：${key}`);
    return `${JSON.stringify(pages[key])}\n`;
  };
  const outcome = main([], { gh });
  assert.equal(outcome.code, 1);
  assert.equal(outcome.plan.mode, 'dry-run');
  assert.equal(outcome.plan.historyPreserved, true);
  assert.deepEqual(outcome.plan.supersededRuns.map(item => item.id), [1, 3]);
  assert.equal(outcome.plan.kept.length, 1);
  assert.equal(outcome.plan.kept[0].branch, 'red');
  assert.deepEqual(outcome.plan.kept[0].notifications.map(item => item.id), ['21']);
  assert.deepEqual(outcome.plan.dismiss.map(item => item.id), ['20']);
  assert.ok(calls.some(args => args.at(-1) === encoded), '含 #、空格、中文的分支名必须以编码后的端点查询');
  assert.ok(!calls.some(args => args.includes('-X')), '试运行不得发出写请求');
});

test('main：--apply 仅标记个人通知线程完成，零 DELETE .../actions/runs/... 调用；用法错误退出码 2 且不发请求', () => {
  const calls = [];
  const pages = {
    'repos/o/r/actions/runs': [{ workflow_runs: [run(1, 10, 'failure'), run(2, 11, 'success'), run(3, 10, 'failure', { head_branch: 'gone' })] }],
    'repos/o/r/git/matching-refs/heads/gone': [],
    'repos/o/r/git/matching-refs/tags/gone': [],
    'notifications?all=true&is_done=false': [[note('31', 'gone'), note('30', 'main')]],
  };
  const gh = (...args) => {
    calls.push(args);
    if (args[0] === 'repo') return 'o/r\n';
    const key = args.at(-1);
    if (key in pages) return `${JSON.stringify(pages[key])}\n`;
    assert.ok(args.includes('-X'), `未预期的读取：${key}`);
    return '';
  };
  const outcome = main(['--apply'], { gh });
  assert.equal(outcome.code, 0);
  assert.equal(outcome.plan.mode, 'apply');
  assert.equal(outcome.plan.historyPreserved, true);
  const writes = calls.filter(args => args.includes('-X')).map(args => args.slice(args.indexOf('-X')));
  assert.deepEqual(writes, [
    ['-X', 'DELETE', 'notifications/threads/30'],
    ['-X', 'DELETE', 'notifications/threads/31'],
  ]);
  assert.equal(
    calls.some(args => args.includes('DELETE') && String(args.at(-1)).includes('actions/runs')),
    false,
    '永远不得发出 DELETE .../actions/runs/... 请求',
  );
  calls.length = 0;
  assert.deepEqual(main(['--force'], { gh }), { code: 2, message: '用法: node scripts/cleanup-ci-failures.mjs [--apply]' });
  assert.deepEqual(calls, []);
});
