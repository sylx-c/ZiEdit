// @vitest-environment jsdom
// 图床配置弹窗、自有图床判定与离线缓存回显的回归测试：
// 零明文凭据（保存后输入框清空、设置对象与落盘参数不含密钥）、严格串行保存时序、保险库状态展示、
// 测试连接先保存后探测、预设模板与最小权限策略复制、未启用时除启用开关 / 保存 / 清除凭据外整表置灰、自有图床豁免外链图拦截并按单参取图。
import { required } from './required';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { Schema } from 'prosemirror-model';
import { setLang, t, tf } from '../src/common/i18n';
import { DEFAULT_SETTINGS, type Settings, type S3CredentialStatus, type TabState } from '../src/common/ipc';
import { createAppDialogs, type AppDialogsCtx } from '../src/shell/app-dialogs';
import { createImageIngest, type ImageIngestCtx } from '../src/shell/image-ingest';
import { imageNodeViewPlugin, type ImageNodeViewOptions } from '../src/markdown-view/pm/nodeviews/image';
import * as imagehost from '../src/markdown-view/imagehost';
import { isOwnedImageHostUrl } from '../src/markdown-view/imagehost';
import type { OverlayMask } from '../src/shell/chrome';

const ipcMocks = vi.hoisted(() => ({
  settingsSave: vi.fn(),
  s3CredentialsSave: vi.fn(),
  s3CredentialsStatus: vi.fn(),
  s3CredentialsClear: vi.fn(),
  s3TestConnection: vi.fn(),
  s3GetImage: vi.fn(),
}));
const clipboard = vi.hoisted(() => ({ write: vi.fn(async () => undefined) }));

vi.mock('../src/common/ipc', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/common/ipc')>();
  return { ...actual, ...ipcMocks };
});
vi.mock('../src/common/clipboard', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/common/clipboard')>();
  return { ...actual, writeClipboardText: clipboard.write };
});
vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '1.0.0' }));

const masks: OverlayMask[] = [];
const views: EditorView[] = [];
const BASE_SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  imageHostEnabled: true,
  s3Endpoint: 'https://minio.example.com:9000',
  s3Region: 'us-east-1',
  s3Bucket: 'photos',
  publicBaseUrl: 'https://cdn.example.com/img',
  s3Prefix: '',
  s3NameTemplate: '{date}/{hash}',
  s3AddressStyle: 'path',
  s3AllowInsecure: false,
  s3StripMetadata: true,
  s3ProviderPreset: 'custom',
};

beforeEach(() => {
  ipcMocks.s3CredentialsStatus.mockResolvedValue(status());
});

afterEach(() => {
  for (const mask of masks.splice(0).reverse()) mask.close();
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
  setLang('zh-CN');
  vi.clearAllMocks();
});

async function flush(): Promise<void> {
  for (let i = 0; i < 24; i++) await Promise.resolve();
}

function status(over: Partial<S3CredentialStatus> = {}): S3CredentialStatus {
  return {
    configured: false,
    storageMode: 'none',
    maskedAccessKey: null,
    targetMatched: true,
    corrupted: false,
    locked: false,
    ...over,
  };
}

function openDialog(settings: Settings = BASE_SETTINGS) {
  const ctx = {
    settings: { ...settings },
    settingsSave: vi.fn(),
    openExternalUrl: vi.fn(),
    importLocalFont: vi.fn(),
    openImageHost: vi.fn(),
  };
  const dialogs = createAppDialogs({ state: ctx, docs: ctx, importLocalFont: ctx.importLocalFont } as unknown as AppDialogsCtx);
  dialogs.openImageHost();
  const mask = required([...document.querySelectorAll<HTMLElement>('.ov-mask')].pop());
  masks.push(mask as unknown as OverlayMask);
  return { ctx, mask };
}

const field = <T extends HTMLElement>(mask: HTMLElement, cls: string): T => required(mask.querySelector<T>(cls));

describe('自有图床 URL 判定', () => {
  const owned = (src: string, over: Partial<Settings> = {}): boolean =>
    isOwnedImageHostUrl(src, { ...BASE_SETTINGS, ...over });

  it('同 scheme + host + port 且落在基址路径下才算自有图床', () => {
    expect(owned('https://cdn.example.com/img/a.png')).toBe(true);
    expect(owned('https://cdn.example.com/img/nested/a.png?x=1')).toBe(true);
    expect(owned('https://CDN.Example.COM/img/a.png')).toBe(true);
    expect(owned('https://cdn.example.com/imgx/a.png')).toBe(false);
    expect(owned('https://cdn.example.com/other/a.png')).toBe(false);
    expect(owned('http://cdn.example.com/img/a.png')).toBe(false);
    expect(owned('https://cdn.example.com:8443/img/a.png')).toBe(false);
    expect(owned('https://evil.example.com/img/a.png')).toBe(false);
    expect(owned('https://cdn.example.com/img/a.png', { imageHostEnabled: false })).toBe(false);
    expect(owned('https://cdn.example.com/img/a.png', { publicBaseUrl: '' })).toBe(false);
  });
});

describe('图床配置弹窗：零明文与串行保存', () => {
  it('保存后 AK/SK 输入框清空，且先落盘设置再提交凭据，设置参数不含任何密钥', async () => {
    ipcMocks.settingsSave.mockResolvedValue(undefined);
    ipcMocks.s3CredentialsSave.mockResolvedValue(status({ configured: true, storageMode: 'os-dpapi', maskedAccessKey: 'zied…dmin' }));
    ipcMocks.s3CredentialsStatus.mockResolvedValue(status({ configured: true, storageMode: 'os-dpapi', maskedAccessKey: 'zied…dmin' }));
    const { mask } = openDialog();
    field<HTMLInputElement>(mask, '.ih-ak').value = 'AK-EXAMPLE';
    field<HTMLInputElement>(mask, '.ih-sk').value = 'secret-example';
    expect(field<HTMLInputElement>(mask, '.ih-strip').checked).toBe(true);
    field<HTMLInputElement>(mask, '.ih-strip').checked = false;

    field<HTMLButtonElement>(mask, '.ih-save').click();
    await vi.waitFor(() => expect(ipcMocks.s3CredentialsSave).toHaveBeenCalledOnce());

    const settingsArg = ipcMocks.settingsSave.mock.calls[0][0] as Record<string, unknown>;
    expect(settingsArg).not.toHaveProperty('s3Credentials');
    expect(settingsArg.s3StripMetadata).toBe(false);
    const serialized = JSON.stringify(settingsArg);
    expect(serialized).not.toContain('AK-EXAMPLE');
    expect(serialized).not.toContain('secret-example');
    expect(ipcMocks.settingsSave.mock.invocationCallOrder[0]).toBeLessThan(ipcMocks.s3CredentialsSave.mock.invocationCallOrder[0]);
    expect(ipcMocks.s3CredentialsSave).toHaveBeenCalledWith('AK-EXAMPLE', 'secret-example');
    expect(field<HTMLInputElement>(mask, '.ih-ak').value).toBe('');
    expect(field<HTMLInputElement>(mask, '.ih-sk').value).toBe('');
    await vi.waitFor(() => expect(field(mask, '.ih-status').textContent).toContain('zied…dmin'));
    expect(field(mask, '.ih-status').textContent).not.toContain('secret-example');
  });

  it('状态行只展示脱敏 AK / 内存降级 / 端点解绑 / 密文损坏提示', async () => {
    ipcMocks.s3CredentialsStatus.mockResolvedValue(status({
      configured: true, storageMode: 'os-dpapi', maskedAccessKey: 'zied…dmin', targetMatched: true,
    }));
    const first = openDialog();
    await vi.waitFor(() => expect(field(first.mask, '.ih-status').textContent).toBe(tf('set.ihCredSaved', 'AK: zied…dmin')));

    ipcMocks.s3CredentialsStatus.mockResolvedValue(status({ configured: true, storageMode: 'memory-only' }));
    const second = openDialog();
    await vi.waitFor(() => expect(field(second.mask, '.ih-status').textContent).toBe(t('set.ihMemOnly')));

    ipcMocks.s3CredentialsStatus.mockResolvedValue(status({ configured: true, storageMode: 'os-dpapi', targetMatched: false }));
    const third = openDialog();
    await vi.waitFor(() => expect(field(third.mask, '.ih-status').textContent).toBe(t('set.ihUnbound')));

    ipcMocks.s3CredentialsStatus.mockResolvedValue(status({ configured: true, corrupted: true }));
    const fourth = openDialog();
    await vi.waitFor(() => expect(field(fourth.mask, '.ih-status').textContent).toBe(t('set.ihCorrupt')));
  });

  it('钥匙串锁定：状态行提示解锁钥匙串，不误报成未配置', async () => {
    ipcMocks.s3CredentialsStatus.mockResolvedValue(status({
      configured: false, corrupted: false, locked: true, storageMode: 'os-secret-service',
    }));
    const { mask } = openDialog();
    await vi.waitFor(() => expect(field(mask, '.ih-status').textContent).toBe(t('set.ihLocked')));
  });

  it('测试连接：表单有未保存修改时先串行保存，再探测并展示延迟 / 本地化错误', async () => {
    ipcMocks.settingsSave.mockResolvedValue(undefined);
    ipcMocks.s3TestConnection.mockResolvedValue({ ok: true, status: 200, latencyMs: 42, code: null });
    const { mask } = openDialog();
    field<HTMLInputElement>(mask, '.ih-endpoint').value = 'https://new.example.com';

    field<HTMLButtonElement>(mask, '.ih-test').click();
    await vi.waitFor(() => expect(ipcMocks.s3TestConnection).toHaveBeenCalledOnce());
    expect(ipcMocks.settingsSave).toHaveBeenCalledOnce();
    expect(ipcMocks.settingsSave.mock.invocationCallOrder[0]).toBeLessThan(ipcMocks.s3TestConnection.mock.invocationCallOrder[0]);
    expect((ipcMocks.settingsSave.mock.calls[0][0] as Record<string, unknown>).s3Endpoint).toBe('https://new.example.com');
    await vi.waitFor(() => expect(field(mask, '.ih-test-result').textContent).toBe(tf('set.ihTestOk', 200, 42)));

    ipcMocks.s3TestConnection.mockRejectedValue(new Error('E6009:metadata'));
    const second = openDialog();
    field<HTMLButtonElement>(second.mask, '.ih-test').click();
    await vi.waitFor(() => expect(field(second.mask, '.ih-test-result').textContent).toBe(tf('set.ihTestFailed', t('ih.E6009'))));
  });

  it('清除凭据调用后端并刷新保险库状态', async () => {
    ipcMocks.s3CredentialsClear.mockResolvedValue(undefined);
    const { mask } = openDialog();
    await flush();
    field<HTMLButtonElement>(mask, '.ih-clear').click();
    await vi.waitFor(() => expect(ipcMocks.s3CredentialsClear).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(ipcMocks.s3CredentialsStatus.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it('未启用图床时表单置灰，但保存与清除凭据仍可点', () => {
    const { mask } = openDialog({ ...BASE_SETTINGS, imageHostEnabled: false });
    const enabled = field<HTMLInputElement>(mask, '.ih-enabled');
    expect(enabled.disabled).toBe(false);
    for (const cls of ['.ih-endpoint', '.ih-region', '.ih-bucket', '.ih-ak', '.ih-sk', '.ih-base', '.ih-prefix', '.ih-template', '.ih-style', '.ih-insecure', '.ih-strip', '.ih-paste', '.ih-preset', '.ih-test', '.ih-policy-copy']) {
      expect((field(mask, cls) as HTMLInputElement).disabled, cls).toBe(true);
    }
    // 关掉启用不等于不能保存或清理已不再使用的凭据
    expect(field<HTMLButtonElement>(mask, '.ih-save').disabled).toBe(false);
    expect(field<HTMLButtonElement>(mask, '.ih-clear').disabled).toBe(false);
    enabled.checked = true;
    enabled.dispatchEvent(new Event('change'));
    expect(field<HTMLInputElement>(mask, '.ih-endpoint').disabled).toBe(false);
    expect(field<HTMLButtonElement>(mask, '.ih-save').disabled).toBe(false);
  });

  it('预设选择填入默认值但不覆盖已输入内容，并随保存持久化', async () => {
    ipcMocks.settingsSave.mockResolvedValue(undefined);
    const { mask } = openDialog({ ...BASE_SETTINGS, s3Region: '', s3Endpoint: 'https://typed.example.com' });
    const preset = field<HTMLSelectElement>(mask, '.ih-preset');
    const endpoint = field<HTMLInputElement>(mask, '.ih-endpoint');
    const region = field<HTMLInputElement>(mask, '.ih-region');

    preset.value = 'r2';
    preset.dispatchEvent(new Event('change'));
    expect(endpoint.value).toBe('https://typed.example.com');
    expect(endpoint.placeholder).toBe('https://<account-id>.r2.cloudflarestorage.com');
    expect(region.value).toBe('auto');
    expect(field<HTMLSelectElement>(mask, '.ih-style').value).toBe('path');
    expect(field<HTMLInputElement>(mask, '.ih-insecure').checked).toBe(false);

    region.value = 'cn-custom';
    preset.value = 'minio';
    preset.dispatchEvent(new Event('change'));
    expect(region.value).toBe('cn-custom');
    expect(field<HTMLInputElement>(mask, '.ih-insecure').checked).toBe(true);

    field<HTMLButtonElement>(mask, '.ih-save').click();
    await vi.waitFor(() => expect(ipcMocks.settingsSave).toHaveBeenCalledOnce());
    expect((ipcMocks.settingsSave.mock.calls[0][0] as Record<string, unknown>).s3ProviderPreset).toBe('minio');
  });

  it('最小权限策略只授权当前桶的 ListBucket 与当前桶 / 前缀的 PutObject + GetObject，并可一键复制', () => {
    const { mask } = openDialog();
    const bucket = field<HTMLInputElement>(mask, '.ih-bucket');
    const prefix = field<HTMLInputElement>(mask, '.ih-prefix');
    bucket.value = 'my-bucket';
    bucket.dispatchEvent(new Event('input'));
    prefix.value = '/img/';
    prefix.dispatchEvent(new Event('input'));

    const code = field<HTMLElement>(mask, '.ih-policy-code');
    const parsed = JSON.parse(code.textContent) as {
      Statement: Array<{ Effect: string; Action: string | string[]; Resource: string }>;
    };
    // 桶级列举（连接测试的 HeadBucket 需要）+ 对象前缀读写，各一条，范围都不出当前桶
    expect(parsed.Statement).toHaveLength(2);
    expect(parsed.Statement[0]).toEqual({ Sid: 'ZiEditListBucket', Effect: 'Allow', Action: 's3:ListBucket', Resource: 'arn:aws:s3:::my-bucket' });
    expect(parsed.Statement[1].Effect).toBe('Allow');
    expect(parsed.Statement[1].Action).toEqual(['s3:PutObject', 's3:GetObject']);
    expect(parsed.Statement[1].Resource).toBe('arn:aws:s3:::my-bucket/img/*');
    expect(code.textContent).not.toMatch(/DeleteObject|PutBucket|s3:\*/);

    field<HTMLButtonElement>(mask, '.ih-policy-copy').click();
    expect(clipboard.write).toHaveBeenCalledWith(code.textContent);
  });
});

describe('自有图床图片的远程策略与缓存回显', () => {
  const schema = new Schema({ nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'inline*', group: 'block', toDOM: () => ['p', 0] },
    text: { group: 'inline' },
    image: {
      inline: true, group: 'inline', atom: true,
      attrs: { src: { default: '' }, alt: { default: '' }, title: { default: null }, width: { default: null }, height: { default: null } },
      toDOM: () => ['span'],
    },
  } });
  const mount = (url: string, options: ImageNodeViewOptions): EditorView => {
    const host = document.createElement('div');
    document.body.append(host);
    const doc = schema.node('doc', null, [schema.node('paragraph', null, [schema.node('image', { src: url, alt: '' })])]);
    const view = new EditorView(host, {
      state: EditorState.create({ schema, doc, plugins: [imageNodeViewPlugin(options) as never] }),
      editable: () => true,
    });
    views.push(view);
    return view;
  };

  it('关闭外部远程图时自有图床图照常显示，其他外链图仍按拦截占位', () => {
    const options: ImageNodeViewOptions = {
      allowRemoteImages: () => false,
      isOwnedImageHostUrl: src => isOwnedImageHostUrl(src, BASE_SETTINGS),
      resolveImage: src => (isOwnedImageHostUrl(src, BASE_SETTINGS) ? 'data:image/png;base64,AA==' : src),
    };
    const own = mount('https://cdn.example.com/img/a.png', options);
    const ownNode = required(own.dom.querySelector<HTMLElement>('[data-image-node]'));
    expect(required(ownNode.querySelector('img')).getAttribute('src')).toBe('data:image/png;base64,AA==');
    expect(required(ownNode.querySelector('.md-image-status')).textContent).not.toBe(t('md.image.blocked'));

    const other = mount('https://tracker.example.com/pixel.png', options);
    const otherNode = required(other.dom.querySelector<HTMLElement>('[data-image-node]'));
    expect(required(otherNode.querySelector('img')).hasAttribute('src')).toBe(false);
    expect(required(otherNode.querySelector('.md-image-status')).textContent).toBe(t('md.image.blocked'));
  });

  it('自有图床 URL 经 s3GetImage(单参) 取回 data URL；非自有地址不发起取图，失败回退占位', async () => {
    ipcMocks.s3GetImage.mockResolvedValue({ mime: 'image/png', dataBase64: 'QUJD', cached: false });
    const ingest = createImageIngest({
      state: { settings: { ...BASE_SETTINGS }, currentMarkdown: undefined, uploadActive: 0 },
      ensureImagehost: async () => imagehost,
      docs: { store: { get: () => ({ path: 'draft://x' }), isCurrent: () => true }, ihEnabled: () => true },
      bytesToBase64: () => '',
      chrome: { renderStatus: () => {} },
      mimeOfPath: () => 'image/png',
    } as unknown as ImageIngestCtx);

    const ownUrl = 'https://cdn.example.com/img/2026-01-a.png';
    await expect(ingest.resolvePmImageDisplay({ path: 'draft://x' } as TabState, ownUrl)).resolves.toBe('data:image/png;base64,QUJD');
    expect(ipcMocks.s3GetImage).toHaveBeenCalledWith(ownUrl);
    expect(ipcMocks.s3GetImage.mock.calls[0]).toHaveLength(1);

    const foreign = 'https://other.example.com/a.png';
    await expect(ingest.resolvePmImageDisplay({ path: 'draft://x' } as TabState, foreign)).resolves.toBe(foreign);
    expect(ipcMocks.s3GetImage).toHaveBeenCalledTimes(1);

    ipcMocks.s3GetImage.mockRejectedValueOnce(new Error('E6004:offline'));
    await expect(ingest.resolvePmImageDisplay({ path: 'draft://x' } as TabState, 'https://cdn.example.com/img/offline.png')).resolves.toBeNull();
  });
});
