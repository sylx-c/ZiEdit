// 发布收口辅助：只读汇总已被取代的 CI 失败记录，并按需把个人通知箱里对应的过期 CI 失败通知标记为完成。
// 永久保留仓库公开 CI 历史轨迹：严禁删除任何 GitHub Actions Workflow Run。
// 「已被取代」= 同一工作流、同一分支或标签上最新一次运行不是失败（成功 / 取消 / 跳过），或该分支 / 标签已从远端删除。
// 最新一次运行仍失败、或还没结束的，整组保留并点名、退出码 1：那是当前真实的红灯，先重跑到绿再处理通知。
// 用法：
//   node scripts/cleanup-ci-failures.mjs          # 只读汇总计划，不动任何东西
//   node scripts/cleanup-ci-failures.mjs --apply  # 仅将个人通知箱中已被取代的失败通知标记完成（不删任何 CI Run）
import { spawnSync } from 'node:child_process';
import { invokedDirectly } from './invoked-directly.mjs';

const ERROR_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);
const groupKey = (workflow, branch) => `${workflow}\u0000${branch}`;
const slim = run => ({ id: run.id, number: run.run_number, workflow: run.name, branch: run.head_branch, conclusion: run.conclusion, attempt: run.run_attempt, url: run.html_url });

/** 失败通知的标题 → { workflow, branch }（「ci workflow run failed for main branch」 /
 *  「ci workflow run, Attempt #2 failed for main branch」）；不是失败通知返回 null。 */
export function failedNotification(title) {
  const hit = /^(.*) workflow run(?:, Attempt #\d+)? failed for (.+) branch$/u.exec(title ?? '');
  return hit ? { workflow: hit[1], branch: hit[2] } : null;
}

/** 收口计划（纯函数，绝不产出任何删除 Workflow Run 的动作）。
 *  notifications 是个人通知箱里的线程（已读 + 未读，不含已标记完成的）。
 *  refExists(branch)：分支或标签是否还在远端——推送事件的分支 / 标签已被删除时，
 *  它剩下的失败运行视为已被取代（仅记录在只读 supersededRuns 汇总并允许清理个人通知，不删运行）。 */
export function cleanupPlan(runs, notifications, slug, refExists = () => true) {
  const groups = new Map();
  for (const run of runs) {
    const group = groups.get(groupKey(run.name, run.head_branch)) ?? { workflow: run.name, branch: run.head_branch, latest: run, runs: [] };
    group.runs.push(run);
    if (run.run_number > group.latest.run_number) group.latest = run;
    groups.set(groupKey(run.name, run.head_branch), group);
  }
  const plan = { slug, mode: 'dry-run', historyPreserved: true, supersededRuns: [], dismiss: [], kept: [] };
  for (const group of groups.values()) {
    const failures = group.runs.filter(run => ERROR_CONCLUSIONS.has(run.conclusion));
    if (!failures.length) continue;
    const green = group.latest.status === 'completed' && !ERROR_CONCLUSIONS.has(group.latest.conclusion);
    // 分支 / 标签已从远端删除时，其历史失败记入只读 supersededRuns（永久保留在公开 CI 历史中，不删）
    const refGone = !green && group.latest.event === 'push' && !refExists(group.branch);
    if (green || refGone) plan.supersededRuns.push(...failures.filter(run => run !== group.latest || refGone));
    else {
      plan.kept.push({
        workflow: group.workflow, branch: group.branch, latest: slim(group.latest),
        reason: group.latest.status === 'completed' ? '最新一次运行仍失败' : '最新一次运行尚未结束',
        runs: failures.map(slim), notifications: [],
      });
    }
  }
  for (const note of notifications) {
    if (note.repository?.full_name !== slug || note.reason !== 'ci_activity') continue;
    const hit = failedNotification(note.subject.title);
    if (!hit) continue;
    // 仍在红灯的分支 / 标签，失败通知一并留着当提醒；其余（已被取代、或对应的运行早已不在）标记完成
    const owner = plan.kept.find(item => groupKey(item.workflow, item.branch) === groupKey(hit.workflow, hit.branch));
    (owner ? owner.notifications : plan.dismiss).push({ id: note.id, title: note.subject.title });
  }
  plan.supersededRuns = plan.supersededRuns.map(slim).sort((a, b) => a.id - b.id);
  plan.dismiss.sort((a, b) => Number(a.id) - Number(b.id));
  return plan;
}

function ghCli(...args) {
  const result = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 256 << 20 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`gh ${args.join(' ')} 失败（退出码 ${result.status}）：${(result.stderr || result.stdout).trim()}`);
  return result.stdout;
}

/** matching-refs 的查询端点。ref 是 URL 路径：分支名里的 / 是路径分隔符，原样保留；
 *  其余字符（#、%、空格、中文等）逐段百分号编码，否则会被当成 URL 语法或被接口拒绝。
 *  返回的是不编码的原 ref 名，调用方照常按全名比对。 */
export function matchingRefsEndpoint(slug, kind, ref) {
  return `repos/${slug}/git/matching-refs/${kind}/${ref.split('/').map(encodeURIComponent).join('/')}`;
}

/** 分支或标签是否还在远端。api 与 main 里同签名：(method, endpoint) → 解析后的 JSON。 */
export function makeRefExists(api, slug) {
  // matching-refs 是前缀匹配，必须逐条比对全名，否则 main 会把 main2 也算成存在
  return ref => ['heads', 'tags'].some(kind =>
    api('GET', matchingRefsEndpoint(slug, kind, ref)).flat().some(item => item.ref === `refs/${kind}/${ref}`));
}

/** 仓库取 gh 在当前目录解析到的那个。返回 { code, plan } 或 { code, message }：
 *  0 = 无红灯阻断；1 = 有仍红 / 未结束的运行，未标记对应通知；2 = 用法错误。
 *  仅在 --apply 时标记个人通知箱线程完成，永远不删除任何 GitHub Actions Workflow Run。 */
export function main(flags, { gh = ghCli } = {}) {
  if (flags.some(flag => flag !== '--apply')) return { code: 2, message: '用法: node scripts/cleanup-ci-failures.mjs [--apply]' };
  const slug = gh('repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner').trim();
  const api = (method, endpoint) => {
    const out = gh('api', ...(method === 'GET' ? ['--paginate', '--slurp'] : ['-X', method]), endpoint);
    return out.trim() ? JSON.parse(out) : [];
  };
  const refExists = makeRefExists(api, slug);
  const plan = cleanupPlan(
    api('GET', `repos/${slug}/actions/runs`).flatMap(page => page.workflow_runs),
    // 通知箱 = 已读 + 未读、尚未标记完成的线程；默认参数只回未读，会漏掉看过但没清的
    api('GET', 'notifications?all=true&is_done=false').flat(), slug, refExists);
  plan.mode = flags.includes('--apply') ? 'apply' : 'dry-run';
  if (plan.mode === 'apply') {
    for (const note of plan.dismiss) api('DELETE', `notifications/threads/${note.id}`);
  }
  return { code: plan.kept.length ? 1 : 0, plan };
}

if (invokedDirectly(process.argv[1], import.meta.url)) {
  const outcome = main(process.argv.slice(2));
  if (outcome.message) { console.error(outcome.message); process.exit(2); }
  console.log(JSON.stringify(outcome.plan, null, 2));
  if (outcome.code) console.error('仍有失败 / 未结束的运行，对应通知未清理：先把 kept 列出的项重跑到绿。');
  process.exit(outcome.code);
}
