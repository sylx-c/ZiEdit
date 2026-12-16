import { required } from '../required';
import { describe, expect, it } from 'vitest';
import { NAV_CRITERIA, analyzeJump, navFirstFrame, navInputOf, navLandedAddress, summarizeJumps } from './gate-nav-forensics.mjs';
import type { NavInput } from './gate-nav-forensics.mjs';

// 导航呈现帧量具的离线回归（010 T015）：合成帧日志喂给 analyzeJump，核对它判 PASS / FAIL / INSUFFICIENT 的边界。
// 帧记录的口径：每条读数取自该帧布局之后（ResizeObserver 回调），cov[f] 是输入后第一个读数帧的视口覆盖采样，gaps 是没读到数的帧时间。
// 这里不冒充原生门禁通过——真机结论以隔离构建上的门禁运行为准；本文件只保证判据不被改回永真 / 永假。

type Frame = Record<string, unknown> & {
  f: number; t: number; mid?: { p: number }; end?: { p: number }; late?: { p: number }; landed?: { p: number };
};
/** analyzeJump 吃的取证记录：测试合成的最小形状（真记录另有 trace / now 等只读字段；cov / first 可 delete 以模拟旧记录）。 */
type NavRecord = {
  armedAt: number;
  frames: Frame[];
  inputs: Array<NavInput & Record<string, unknown>>;
  cov?: Record<number, Frame>;
  first?: Frame;
  coverageEnd?: Record<string, number> | null;
  meta: Record<string, unknown>;
};
const midBlock = (top = 400) => ({ p: 1, top, bottom: top + 25.5, h: 25.5, text: 1 });
const endBlock = (top = 774.5, bottom = 800) => ({ p: 1, top, bottom, h: bottom - top, text: 1 });
/** 一条帧记录：读数在该帧布局之后取（ft = 帧时间，gaps = 上一次读数以来没有读到数的帧时间）。 */
const frame = (t: number, over: Partial<Frame> = {}): Frame & { t: number } => ({ f: 0, ft: t, t, gaps: [], st: 50000, sh: 100000, ch: 800, vh: 800, sp: 0, gen: 1, mid: midBlock(), end: { p: 0 }, late: { p: 0 }, ...over });
/** 中段整像素点击点到的地址所在的块：首帧它的块顶在视口顶之上 12.75px（点到的位置在视口顶），语料标记另在视口里。 */
const landedBlock = (top = -12.75) => ({ p: 1, top, bottom: top + 25.5, h: 25.5, text: 1 });
const landedMeta = { index: 199, type: 'paragraph', kind: null, text: 'Marker-200 paragraph text.', offset: 12.75 };
/** 干净落地：输入前 3 帧，输入后从 400 到 2250 稳定不动；输入后第一个读数帧带一份正常的视口覆盖采样。
 *  中段点击的记录带点到的地址（landed）：首帧按它判，语料标记只作位移的锚。 */
const clean = (target: 'mid' | 'end' | 'late' = 'mid', extra: Frame[] = []): NavRecord => {
  const pre = [frame(50), frame(80), frame(95)];
  const post: Frame[] = [];
  const mid = target === 'mid' ? { landed: landedBlock(), mid: midBlock() } : { [target]: target === 'end' ? endBlock() : midBlock() };
  for (let t = 110; t <= 2250; t += 31) post.push(frame(t, { ...mid, ...(target === 'end' ? { st: 99200 } : {}) }));
  const frames = [...pre, ...post, ...extra];
  frames.forEach((f, i) => { f.f = i + 1; });
  const cov = { content: 0.78, spacer: 0, placeholder: 0, blank: 0.22, other: 0 };
  return { armedAt: 40, frames, inputs: [down(100)], cov: { [frames[3].f]: { f: frames[3].f, t: frames[3].t, ...cov } }, first: { f: frames[3].f, t: frames[3].t, ...cov },
    meta: { timeOrigin: 1700000000000, prosePaddingBottom: 0, ...(target === 'mid' ? { landed: landedMeta } : {}) } };
};
/** 首帧目标缺失（替身症状：旧画面 / 占位）：语料标记与点到的块都不在页面里。 */
const dropFirstTarget = (record: NavRecord, key: 'mid' | 'end' | 'late' = 'mid'): void => { record.frames[3][key] = { p: 0 }; if (record.frames[3].landed) record.frames[3].landed = { p: 0 }; };
const down = (t = 100) => ({ type: 'down', t, x: 1200, y: 300, target: 'mm-canvas', map: 1, buttons: 1 });

describe('输入与首次呈现帧', () => {
  it('点击取最后一次按下，拖动只认最后一次移动', () => {
    const inputs = [{ type: 'down', t: 1 }, { type: 'move', t: 2 }, { type: 'move', t: 3 }, { type: 'up', t: 4 }];
    expect(required(navInputOf(inputs, 'click')).t).toBe(1);
    expect(required(navInputOf(inputs, 'drag')).t).toBe(3);
    expect(navInputOf([], 'click')).toBeNull();
  });
  it('第一条不早于输入时刻的帧记录就是输入后首次呈现；没有则 -1', () => {
    const frames = [frame(10), frame(20), frame(30)];
    expect(navFirstFrame(frames, 20)).toBe(1);
    expect(navFirstFrame(frames, 31)).toBe(-1);
  });
});

describe('analyzeJump：中段点击', () => {
  it('首帧已有目标正文、无占位、目标在视口内、400–2000 ms 不动 → PASS', () => {
    const a = analyzeJump(clean('mid'), { target: 'mid' });
    expect(a.verdict).toBe('PASS');
    expect(a.first?.clean).toBe(true);
    expect(a.anchor?.maxAbs).toBe(0);
    expect(a.frames?.pre).toBe(3);
  });

  it('替身症状一：首帧落在合并占位上（目标未呈现、占位入视）→ FAIL，并列出两条首帧缺陷', () => {
    const record = clean('mid');
    const first = record.frames[3];
    dropFirstTarget(record); first.sp = 640;
    const a = analyzeJump(record, { target: 'mid' });
    expect(a.verdict).toBe('FAIL');
    expect(a.reasons).toEqual(['first-frame:no-target', 'first-frame:placeholder-in-viewport']);
    expect(a.first?.clean).toBe(false);
  });

  it('替身症状二：首帧还是旧画面（目标不在视口、无占位）→ FAIL', () => {
    const record = clean('mid');
    dropFirstTarget(record);
    const a = analyzeJump(record, { target: 'mid' });
    expect(a.verdict).toBe('FAIL');
    expect(a.reasons).toEqual(['first-frame:no-target']);
  });

  it('点到的块在页面里但没落到视口顶（差了 27px）→ FAIL', () => {
    const record = clean('mid');
    record.frames[3].landed = landedBlock(-40);
    const a = analyzeJump(record, { target: 'mid' });
    expect(a.reasons).toEqual(['first-frame:target-outside-viewport']);
  });

  it('停手后自动下滑 3 px → FAIL anchor:drift，位移量写明', () => {
    const record = clean('mid');
    record.frames.forEach(f => { if (f.t >= 900) f.mid = midBlock(403); });
    const a = analyzeJump(record, { target: 'mid' });
    expect(a.verdict).toBe('FAIL');
    expect(a.reasons).toEqual(['anchor:drift']);
    expect(a.anchor?.maxAbs).toBe(3);
  });

  it('停手后目标块被换出窗口（锚点丢失）→ FAIL anchor:lost', () => {
    const record = clean('mid');
    record.frames.forEach(f => { if (f.t >= 1500) f.mid = { p: 0 }; });
    const a = analyzeJump(record, { target: 'mid' });
    expect(a.reasons).toEqual(['anchor:lost']);
  });
});

describe('analyzeJump：视口覆盖采样（首帧布局之后采的「这一帧视口里是什么」）', () => {
  it('首帧的视口覆盖采样按帧号取出：正文 / 占位 / 空白占比原样带出', () => {
    const record = clean('mid');
    record.coverageEnd = { content: 0.7, spacer: 0, placeholder: 0, blank: 0.3, other: 0 };
    const a = analyzeJump(record, { target: 'mid' });
    expect(a.first?.coverage).toMatchObject({ content: 0.78, spacer: 0, placeholder: 0 });
    expect(a.first?.blank).toBe(0.22);
    expect(a.coverageEnd?.content).toBe(0.7);
  });
  it('首帧视口里是占位块（几何上合并占位为 0，覆盖采样却显示占位）→ FAIL first-frame:placeholder-in-viewport', () => {
    const record = clean('mid');
    expect(record.cov).toBeTruthy();
    required(record.cov)[record.frames[3].f] = { f: record.frames[3].f, t: 110, content: 0.3, spacer: 0, placeholder: 0.7, blank: 0, other: 0 };
    const a = analyzeJump(record, { target: 'mid' });
    expect(a.verdict).toBe('FAIL');
    expect(a.reasons).toEqual(['first-frame:placeholder-in-viewport']);
    expect(a.first?.placeholderShare).toBe(0.7);
    expect(a.first?.clean).toBe(false);
  });
  it('首帧视口大部分空白（目标在、占位为 0）→ FAIL first-frame:mostly-blank', () => {
    const record = clean('mid');
    expect(record.cov).toBeTruthy();
    required(record.cov)[record.frames[3].f] = { f: record.frames[3].f, t: 110, content: 0.1, spacer: 0, placeholder: 0, blank: 0.9, other: 0 };
    const a = analyzeJump(record, { target: 'mid' });
    expect(a.reasons).toEqual(['first-frame:mostly-blank']);
    expect(a.first?.clean).toBe(false);
  });
  it('首帧没有覆盖采样 → 无法核对该帧画面 → INSUFFICIENT first-frame:coverage-missing；已量到的几何缺陷仍判 FAIL', () => {
    const record = clean('mid');
    delete record.cov; delete record.first;
    expect(analyzeJump(record, { target: 'mid' })).toMatchObject({ verdict: 'INSUFFICIENT', evidence: ['first-frame:coverage-missing'], first: { coverage: null } });
    dropFirstTarget(record);
    expect(analyzeJump(record, { target: 'mid' })).toMatchObject({ verdict: 'FAIL', reasons: ['first-frame:no-target'], evidence: ['first-frame:coverage-missing'] });
  });
  it('只有 first 没有逐帧 cov 时退回 first；帧号对不上就不冒领', () => {
    const record = clean('mid');
    delete record.cov;
    expect(analyzeJump(record, { target: 'mid' }).first?.coverage).toMatchObject({ content: 0.78 });
    expect(record.first).toBeTruthy(); // 帧号故意对不上：首帧采样的 f 改掉后不再冒领
    required(record.first).f = record.frames[3].f + 1;
    expect(analyzeJump(record, { target: 'mid' })).toMatchObject({ verdict: 'INSUFFICIENT', evidence: ['first-frame:coverage-missing'] });
  });
  it('输入之后、首个读数之前有没有读到数的帧 → 无法区分首次呈现 → INSUFFICIENT；输入之前的不算', () => {
    const record = clean('mid');
    record.frames[3].gaps = [95];
    expect(analyzeJump(record, { target: 'mid' }).verdict).toBe('PASS');
    record.frames[3].gaps = [95, 105];
    const a = analyzeJump(record, { target: 'mid' });
    expect(a).toMatchObject({ verdict: 'INSUFFICIENT', evidence: ['first-frame:unsampled-frame'] });
    expect(a.frames?.unsampledBeforeFirst).toBe(1);
    expect(summarizeJumps([{ analysis: a }]).unsampled).toBe(1);
  });
});


describe('analyzeJump：证据不足（fail-closed）', () => {
  it('输入后一帧都没录到 → INSUFFICIENT', () => {
    const record = clean('mid');
    record.frames = record.frames.filter(f => f.t < 100);
    expect(analyzeJump(record, { target: 'mid' })).toMatchObject({ verdict: 'INSUFFICIENT', evidence: ['no-post-input-frame'] });
  });
  it('输入前没有帧（取证未启动）→ INSUFFICIENT，哪怕后面的读数全干净', () => {
    const record = clean('mid');
    record.frames = record.frames.filter(f => f.t >= 100);
    expect(analyzeJump(record, { target: 'mid' })).toMatchObject({ verdict: 'INSUFFICIENT', evidence: ['no-pre-input-frame'] });
  });
  it('页面没看到按下（输入没打到地图）→ INSUFFICIENT', () => {
    const record = clean('mid');
    record.inputs = [];
    expect(analyzeJump(record, { target: 'mid' })).toMatchObject({ verdict: 'INSUFFICIENT', evidence: ['no-input-stamp'] });
  });
  it('按下落在地图之外 → FAIL input:not-on-minimap', () => {
    const record = clean('mid');
    record.inputs[0].map = 0; record.inputs[0].target = 'md-prose';
    expect(analyzeJump(record, { target: 'mid' }).reasons).toContain('input:not-on-minimap');
  });
  it('位移窗口里没有帧（采集中断）→ INSUFFICIENT；但已量到的首帧缺陷仍判 FAIL', () => {
    const short = clean('mid');
    short.frames = short.frames.filter(f => f.t <= 300);
    expect(analyzeJump(short, { target: 'mid' })).toMatchObject({ verdict: 'INSUFFICIENT', evidence: ['anchor:no-frames-in-window'] });
    dropFirstTarget(short);
    expect(analyzeJump(short, { target: 'mid' })).toMatchObject({ verdict: 'FAIL', reasons: ['first-frame:no-target'] });
  });
});

describe('analyzeJump：末端贴底', () => {
  it('首帧末块底边贴齐视口底边并保持 → PASS', () => {
    const a = analyzeJump(clean('end'), { target: 'end' });
    expect(a.verdict).toBe('PASS');
    expect(a.end?.maxAbsBottom).toBe(0);
    expect(a.end?.maxGap).toBe(0);
  });
  it('末块底边离视口底边 96 px（内边距留白）→ FAIL end:not-flush', () => {
    const record = clean('end');
    record.frames.forEach(f => { if (f.end?.p === 1) f.end = endBlock(678.5, 704); });
    const a = analyzeJump(record, { target: 'end', flushMode: 'block-bottom' });
    expect(a.reasons).toEqual(['end:not-flush']);
    expect(a.end?.firstBottomDiff).toBe(-96);
    // 按「滚动位置到文档底」口径同一份记录是贴底的：两种口径分别记录，由门禁的常量决定用哪一个
    expect(analyzeJump(record, { target: 'end', flushMode: 'scroll-max' }).verdict).toBe('PASS');
  });
  it('先贴底、停手后被顶离底边（末块随之上移）→ FAIL：贴底丢失，锚点也漂了', () => {
    const record = clean('end');
    record.frames.forEach(f => { if (f.t >= 1000) { f.st = 99100; f.end = endBlock(674.5, 700); } });
    expect(analyzeJump(record, { target: 'end', flushMode: 'block-bottom' }).reasons).toEqual(['anchor:drift', 'end:not-flush']);
  });
});

describe('analyzeJump：立即反向滚轮', () => {
  const wheeled = (target: 'mid' | 'end', { repinned = false } = {}) => {
    const record = clean(target);
    record.inputs.push({ type: 'wheel', t: 112, x: 600, y: 400, target: 'md-pm-scroll', dy: -240 });
    record.frames.forEach(f => {
      if (f.t < 112) return;
      if (target === 'end') { f.st = 99200 - 240; f.end = endBlock(534.5, 560); }
      else { f.st = 50000 - 240; f.mid = midBlock(640); }
    });
    if (repinned && target === 'end') record.frames.forEach(f => { if (f.t >= 600) { f.st = 99200; f.end = endBlock(); } });
    return record;
  };
  it('中段落点后立即向上滚轮：滚动位置离开落点且之后不回漂 → PASS', () => {
    const a = analyzeJump(wheeled('mid'), { target: 'mid', wheel: true });
    expect(a.verdict).toBe('PASS');
    expect(a.wheel).toHaveProperty('moved', 240);
  });
  it('末端贴底后立即向上滚轮：贴底取消且不回漂 → PASS；被重新贴回底边 → FAIL', () => {
    const ok = analyzeJump(wheeled('end'), { target: 'end', wheel: true });
    expect(ok.verdict).toBe('PASS');
    const a = analyzeJump(wheeled('end', { repinned: true }), { target: 'end', wheel: true });
    expect(a.verdict).toBe('FAIL');
    // 滚轮当时是生效了的（紧接着的帧滚动位置离开了落点），之后被重新贴回底边：贴底未取消、再回漂
    expect(a.reasons).toEqual(['wheel:re-pinned-end', 'wheel:drift']);
    expect(a.wheel).toHaveProperty('moved', 240);
  });

  it('滚轮事件没有落到滚动容器（页面收到但位置与内容都不动）→ INSUFFICIENT wheel:not-delivered，不判产品失败', () => {
    // 真机（2026-11-29）：CDP 注入的 wheel 偶发命中无类名的容器，页面收到事件但没有任何滚动；
    // 量具若拿滚轮后首帧当参考，会把落位补偿的余量记成 240 px「回漂」。输入未送达 = 证据不足，由驱动重试一次。
    const record = clean('mid');
    record.inputs.push({ type: 'wheel', t: 112, x: 600, y: 400, target: '', tag: 'HTML', dy: -240 });
    // 滚轮之后帧不动（未送达），但落位后的分批重估仍让锚点在停手窗口内挪动——这正是曾被误判成「回漂」的形态
    record.frames.forEach(f => { if (f.t >= 600 && f.mid) f.mid = midBlock(400); });
    const a = analyzeJump(record, { target: 'mid', wheel: true });
    expect(a.evidence).toEqual(['wheel:not-delivered']);
    expect(a.reasons ?? []).not.toContain('wheel:drift');
    expect(a.reasons ?? []).not.toContain('wheel:not-applied');
  });
  it('滚轮没生效（落位补偿吞掉了新输入）→ FAIL wheel:not-applied', () => {
    const record = clean('mid');
    record.inputs.push({ type: 'wheel', t: 112, x: 600, y: 400, target: 'md-pm-scroll', dy: -240 });
    const a = analyzeJump(record, { target: 'mid', wheel: true });
    expect(a.reasons).toEqual(['wheel:not-applied']);
  });
  it('滚轮后紧接着的帧已离开落点、停手后校准重估把滚动位置改走（眼前的内容由锚点保持）→ 滚轮算接管，不判 not-applied', () => {
    // 真机（2026-11-28）：滚轮后内容挪了 240px；随后的分批重估把滚动位置又改了八千像素，内容不动。拿停手后的滚动位置量「接管」是量具的错
    const record = clean('mid');
    record.inputs.push({ type: 'wheel', t: 112, x: 600, y: 400, target: 'md-pm-scroll', dy: -240 });
    record.frames.forEach(f => {
      if (f.t < 112) return;
      if (f.t < 500) { f.st = 50000 - 240; f.mid = midBlock(640); }
      else { f.st = 50000 + 8000; f.mid = midBlock(640); } // 重估把上方的估算抬高，滚动位置跟着涨，标记不动
    });
    const a = analyzeJump(record, { target: 'mid', wheel: true });
    expect(a.verdict).toBe('PASS');
    expect(a.wheel).toHaveProperty('moved', 240);
    expect(a.wheel).toHaveProperty('finalSt', 58000);
  });
});

describe('analyzeJump：整像素点击与按比例落位（量具前提，2026-11-28 实测）', () => {
  /** 中段整像素点击：点到的块落在视口顶；语料标记落在视口之外（一条轨道像素约合正文一千像素）。 */
  const clicked = (markTop = 900) => {
    const record = clean('mid');
    record.frames.forEach(f => { f.mid = midBlock(markTop); });
    return record;
  };
  it('点到的块顶在「视口顶之上 offset」处（点到的位置在视口顶）、语料标记在视口外 → PASS；位移仍按语料标记量', () => {
    const a = analyzeJump(clicked(900), { target: 'mid' });
    expect(a.verdict).toBe('PASS');
    expect(a.first?.key).toBe('landed');
    expect(a.first?.top).toBe(-12.75);
    expect(a.first?.inViewport).toBe(true);
    expect(a.anchor?.maxAbs).toBe(0);
  });
  it('点到的块没有正好落在视口顶（差 3px）→ FAIL first-frame:target-outside-viewport', () => {
    const record = clicked(900);
    record.frames[3].landed = landedBlock(-15.75);
    expect(analyzeJump(record, { target: 'mid' }).reasons).toEqual(['first-frame:target-outside-viewport']);
  });
  it('没有记下点到的地址（旧记录）→ 退回按语料标记判，并记证据不足', () => {
    const record = clean('mid');
    delete record.meta.landed;
    record.frames.forEach(f => { delete f.landed; });
    expect(analyzeJump(record, { target: 'mid' })).toMatchObject({ verdict: 'INSUFFICIENT', evidence: ['first-frame:landed-address-missing'], first: { key: 'mid' } });
  });
  it('纵向位置反查块与块内偏移：与地图同一规则（空隙归下一块，块内按比例）', () => {
    const tableAt = (k: number) => k * 100;
    expect(navLandedAddress(250, 10, tableAt, () => 100)).toEqual({ index: 2, within: 0.5, offset: 50 });
    expect(navLandedAddress(295, 10, tableAt, () => 40)).toEqual({ index: 3, within: 0, offset: 0 }); // 第 2 块底边之后的空隙
    expect(navLandedAddress(950, 10, tableAt, () => 40)).toEqual({ index: 9, within: 1, offset: 40 }); // 末块底边之后：钳在块内 1
    expect(navLandedAddress(100, 0, tableAt, () => 40)).toBeNull();
  });
  it('按比例落位（不经鼠标）：输入取 land 记录，不要求落在地图上；首帧按点到的地址判——标记中心在视口顶（块顶在顶上半个块高），整块在视口外顶边之下也不算缺陷', () => {
    const record = clean('late');
    record.inputs = [{ type: 'land', t: 100, x: 0, y: 0, target: 'rail-surface', map: 1, dy: null, buttons: 0, ratio: 0.7218 }];
    record.meta.landed = { index: 4971, type: 'paragraph', kind: null, text: 'NAV-LATE-MARK', offset: 12.75 };
    record.frames.forEach(f => { f.late = midBlock(-12.75); f.landed = landedBlock(-12.75); });
    const a = analyzeJump(record, { target: 'late', inputKind: 'ratio' });
    expect(a.verdict).toBe('PASS');
    expect(a.input?.type).toBe('land');
    expect(a.first?.key).toBe('landed');
    expect(navInputOf(record.inputs, 'click')).toBeNull();
  });
});

describe('analyzeJump：晚到出图', () => {
  /** 晚到场景按比例落到标记中心（不经鼠标，见「整像素点击与按比例落位」）：首帧点到的块在视口顶，语料标记另记。 */
  const lateRecord = (grow: number) => {
    const record = clean('late');
    record.inputs = [{ type: 'land', t: 100, x: 0, y: 0, target: 'rail-surface', map: 1, dy: null, buttons: 0, ratio: 0.7218 }];
    record.meta.landed = { index: 4971, type: 'paragraph', kind: null, text: 'NAV-LATE-MARK', offset: 12.75 };
    record.frames.forEach(f => {
      f.late = midBlock(300); f.landed = landedBlock(-12.75);
      f.lh = { img: f.t >= 1100 ? grow : 0, math: 40, loaded: f.t >= 1100 ? 1 : 0, mathState: 'ready' };
    });
    return record;
  };
  it('停手后图片在 400–2000 ms 窗口内出图，锚点不动 → PASS', () => {
    const a = analyzeJump(lateRecord(240), { target: 'late', inputKind: 'ratio', late: true });
    expect(a.verdict).toBe('PASS');
    expect(a.late).toHaveProperty('imgGrow', 240);
  });
  it('图片早已到位（这次没验到晚到）→ INSUFFICIENT late:not-exercised', () => {
    const a = analyzeJump(lateRecord(0), { target: 'late', inputKind: 'ratio', late: true });
    expect(a.verdict).toBe('INSUFFICIENT');
    expect(a.evidence).toEqual(['late:not-exercised']);
  });
  it('晚到出图把锚点顶走 → FAIL anchor:drift', () => {
    const record = lateRecord(240);
    record.frames.forEach(f => { if (f.t >= 1100) f.late = midBlock(540); });
    expect(analyzeJump(record, { target: 'late', inputKind: 'ratio', late: true }).reasons).toEqual(['anchor:drift']);
  });
});

describe('汇总与常量', () => {
  it('计数、首帧空白次数与最大位移', () => {
    const items = [clean('mid'), clean('mid'), clean('end')].map(record => ({ analysis: analyzeJump(record, { target: record.frames[3].end?.p === 1 ? 'end' : 'mid' }) }));
    expect(items[1].analysis.first).toBeTruthy();
    required(items[1].analysis.first).clean = false; items[1].analysis.verdict = 'FAIL'; items[1].analysis.reasons = ['first-frame:no-target'];
    expect(items[2].analysis.anchor).toBeTruthy();
    required(items[2].analysis.anchor).maxAbs = 0.5;
    const sum = summarizeJumps(items);
    expect(sum).toMatchObject({ n: 3, pass: 2, fail: 1, blankFirst: 1, maxDrift: 0.5 });
    expect(sum.reasons).toEqual({ 'first-frame:no-target': 1 });
  });
  it('判据常量与导航契约一致：400–2000 ms、位移 1 px、贴底 1 px', () => {
    expect(NAV_CRITERIA.anchorMs).toBe(400);
    expect(NAV_CRITERIA.horizonMs).toBe(2000);
    expect(NAV_CRITERIA.driftMaxPx).toBe(1);
    expect(NAV_CRITERIA.flushMaxPx).toBe(1);
  });
});
