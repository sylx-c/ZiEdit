import { describe, expect, it } from 'vitest';
import { MountEpoch } from './mount-epoch';

describe('挂载代次', () => {
  it('新代次作废旧异步挂载', () => {
    const epoch = new MountEpoch();
    const old = epoch.next();
    expect(epoch.isCurrent(old)).toBe(true);
    epoch.next();
    expect(epoch.isCurrent(old)).toBe(false);
  });
  it('路径锁独立，不影响其他文件挂载', () => {
    const epoch = new MountEpoch();
    epoch.lock('a'); epoch.lock('b');
    epoch.unlock('a');
    expect(epoch.locked('a')).toBe(false);
    expect(epoch.locked('b')).toBe(true);
  });
  it('票据记住签发时的代次：代次推进后旧票据一律失效，新票据有效', () => {
    const epoch = new MountEpoch();
    const old = epoch.ticket();
    expect(old.isCurrent()).toBe(true);
    epoch.next();
    const fresh = epoch.ticket();
    expect(old.isCurrent()).toBe(false);
    expect(fresh.isCurrent()).toBe(true);
    expect(fresh.seq).toBe(1);
  });
  it('路径锁的获取与释放不改变代次，重复解锁无害', () => {
    const epoch = new MountEpoch();
    const ticket = epoch.ticket();
    epoch.lock('a'); epoch.unlock('a'); epoch.unlock('a');
    expect(ticket.isCurrent()).toBe(true);
    expect(epoch.locked('a')).toBe(false);
    expect(epoch.value).toBe(0);
  });
});
