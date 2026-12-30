// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { createRemoteImagePrompter, hasExternalRemoteImage, type RemoteImageDoc, type RemoteImagePromptDeps } from './remote-image-prompt';

/** 顺序访问各图片 src 的最小文档替身；非 image 节点混在中间确认不会被误判 */
function doc(...srcs: string[]): RemoteImageDoc {
  return {
    descendants(f) {
      for (const src of srcs) {
        if (!f({ type: { name: src.startsWith('#') ? 'text' : 'image' }, attrs: { src } })) return;
      }
    },
  };
}

function harness(confirm: RemoteImagePromptDeps['confirm']) {
  const state = { allowed: false, enabled: 0 };
  const deps: RemoteImagePromptDeps = {
    isAllowed: () => state.allowed,
    isOwned: src => src.startsWith('https://own.test/'),
    confirm,
    enable: () => { state.enabled++; state.allowed = true; },
  };
  return { deps, state };
}

/** 可外部了结的承诺（lib ES2020 没有 Promise.withResolvers） */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

describe('hasExternalRemoteImage', () => {
  it('只有自有图床之外的远程图片才算；本地、data、自有图床都不算', () => {
    const owned = (src: string) => src.startsWith('https://own.test/');
    expect(hasExternalRemoteImage(doc('../a.png', 'data:image/png;base64,AA==', 'https://own.test/x.png'), owned)).toBe(false);
    expect(hasExternalRemoteImage(doc('../a.png', '//cdn.example/p.png'), owned)).toBe(true);
    expect(hasExternalRemoteImage(doc('#text', 'https://cdn.example/p.png'), owned)).toBe(true);
  });
});

describe('createRemoteImagePrompter', () => {
  it('无外部远程图或已允许时不提示；已允许时打开过的文档不算「提示过」，关闭后首次拒绝仍会提示一次', async () => {
    const confirm = vi.fn(async () => false);
    const prompter = createRemoteImagePrompter();
    await prompter.offer('/docs/a.md', doc('../a.png'), harness(confirm).deps);
    await prompter.offer('/docs/b.md', doc('https://own.test/x.png'), harness(confirm).deps);
    const { deps, state } = harness(confirm);
    state.allowed = true;
    await prompter.offer('/docs/c.md', doc('https://cdn.example/p.png'), deps);
    expect(confirm).not.toHaveBeenCalled();
    state.allowed = false;
    await prompter.offer('/docs/c.md', doc('https://cdn.example/p.png'), deps);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('同一路径重复 offer 只提示一次', async () => {
    const confirm = vi.fn(async () => false);
    const { deps } = harness(confirm);
    const prompter = createRemoteImagePrompter();
    await prompter.offer('/docs/a.md', doc('https://cdn.example/p.png'), deps);
    await prompter.offer('/docs/a.md', doc('https://cdn.example/p.png'), deps);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('两个路径串行提示：前一个未答复前后一个不弹', async () => {
    const first = deferred<boolean>();
    const confirm = vi.fn((message: string) => (message.includes('a.md') ? first.promise : Promise.resolve(false)));
    const { deps } = harness(confirm);
    const prompter = createRemoteImagePrompter();
    const a = prompter.offer('/docs/a.md', doc('https://cdn.example/a.png'), deps);
    const b = prompter.offer('/docs/b.md', doc('https://cdn.example/b.png'), deps);
    await Promise.resolve(); await Promise.resolve();
    expect(confirm).toHaveBeenCalledTimes(1);
    first.resolve(false);
    await Promise.all([a, b]);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(confirm.mock.calls.map(call => call[0])).toEqual([expect.stringContaining('a.md'), expect.stringContaining('b.md')]);
  });

  it('取消不开启设置', async () => {
    const confirm = vi.fn(async () => false);
    const { deps, state } = harness(confirm);
    await createRemoteImagePrompter().offer('/docs/a.md', doc('https://cdn.example/p.png'), deps);
    expect(state.enabled).toBe(0);
  });

  it('确认只开启一次：提示点明文档名，确认后 enable 恰好一次', async () => {
    const confirm = vi.fn(async (_message: string, _title: string) => true);
    const { deps, state } = harness(confirm);
    await createRemoteImagePrompter().offer('E:\\docs\\notes\\a.md', doc('https://cdn.example/p.png'), deps);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0]).toContain('a.md');
    expect(confirm.mock.calls[0][1]).not.toBe('');
    expect(state.enabled).toBe(1);
  });

  it('排队期间前一篇的确认已开启全局设置：后一篇不再弹窗', async () => {
    const first = deferred<boolean>();
    const confirm = vi.fn((message: string) => (message.includes('a.md') ? first.promise : Promise.resolve(false)));
    const { deps } = harness(confirm);
    const prompter = createRemoteImagePrompter();
    const a = prompter.offer('/docs/a.md', doc('https://cdn.example/a.png'), deps);
    const b = prompter.offer('/docs/b.md', doc('https://cdn.example/b.png'), deps);
    first.resolve(true);
    await Promise.all([a, b]);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('仅本次许可不写全局设置、不跨会话生效，关闭标签清除，排队期间关闭不再弹窗', async () => {
    const prompter = createRemoteImagePrompter();
    let open = true;
    const state = { allowed: false, enabled: 0, sessionAllowedCalls: 0 };
    const deps: RemoteImagePromptDeps = {
      sessionId: 10,
      isCurrent: () => open,
      isAllowed: () => state.allowed,
      isOwned: () => false,
      choose: async () => 'session',
      confirm: async () => false,
      enable: () => { state.enabled++; state.allowed = true; },
      onSessionAllow: () => { state.sessionAllowedCalls++; },
    };
    await prompter.offer('/docs/s1.md', doc('https://cdn.example/a.png'), deps);
    expect(state.enabled).toBe(0);
    expect(state.allowed).toBe(false);
    expect(state.sessionAllowedCalls).toBe(1);
    expect(prompter.isSessionAllowed(10)).toBe(true);
    expect(prompter.isSessionAllowed(11)).toBe(false);
    prompter.clearSession(10);
    expect(prompter.isSessionAllowed(10)).toBe(false);

    // 排队期间关闭标签不再弹窗
    const first = deferred<boolean>();
    const confirm = vi.fn((message: string) => (message.includes('p1.md') ? first.promise : Promise.resolve(true)));
    const a = prompter.offer('/docs/p1.md', doc('https://cdn.example/1.png'), { ...harness(confirm).deps });
    let bOpen = true;
    const b = prompter.offer('/docs/p2.md', doc('https://cdn.example/2.png'), {
      ...harness(confirm).deps,
      isCurrent: () => bOpen,
    });
    bOpen = false;
    first.resolve(false);
    await Promise.all([a, b]);
    expect(confirm).toHaveBeenCalledTimes(1);
    open = false;
  });

  it('远程图片三态弹窗正文与三个按钮文案中英文完全一致，不再残留旧版取消/确定描述 (US3)', async () => {
    const { dict, setLang, t, tf } = await import('../../common/i18n');
    const { openRemoteImageDecisionDialog } = await import('../workflow-dialogs');
    for (const lang of ['zh-CN', 'en-US'] as const) {
      setLang(lang);
      const bodyText = tf('md.remoteImagesPrompt', 'sample.md');
      const blockLabel = t('md.remoteBlock');
      const onceLabel = t('md.remoteOnce');
      const alwaysLabel = t('md.remoteAlways');
      expect(bodyText).toContain(blockLabel);
      expect(bodyText).toContain(onceLabel);
      expect(bodyText).toContain(alwaysLabel);
      if (lang === 'zh-CN') {
        expect(bodyText).not.toContain('取消则继续阻止');
        expect(bodyText).not.toContain('「确定」');
      } else {
        expect(bodyText).not.toContain('Cancel keeps');
        expect(bodyText).not.toContain('OK turns on');
      }
      const p = openRemoteImageDecisionDialog(bodyText);
      const buttons = [...document.querySelectorAll<HTMLButtonElement>('.remote-img-dlg .dlg-btn')];
      expect(buttons.map(b => b.textContent)).toEqual([blockLabel, onceLabel, alwaysLabel]);
      buttons[1]?.click();
      expect(await p).toBe('session');
      expect(dict(lang)['md.remoteImagesPrompt']).toBeTruthy();
    }
    setLang('zh-CN');
  });
});
