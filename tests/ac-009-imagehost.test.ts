// @vitest-environment jsdom
// 009 v0.2 验收锁（UX-C6 图床 / ADR 016 网络例外）：
//   AC-1 配置形状与缺省（imageHostConfigOf + 启用开关默认关）；
//   AC-3 命名与去重（{date}/{hash} 幂等键、同内容并发合并 + 会话内复用 → 单次 put）；
//   规则 7 ≤2 并发队列；E6001/E6003 上传前拒绝（不发起 put）；
//   规则 4 imageIngestPlan 判决单一函数（未启用本地兜底 / 智能上传 / 直连）；
//   规则 5/6 对象键、URL 编码、alt 转义与插入片段；
//   规则 10 渲染面远程图回填（host 全等过滤、幂等标记、失败静默 + 缓存逐出重试）；
//   源契约锁（lib.rs 三命令注册 / Cargo.toml reqwest rustls / CSP 零变更 / app 三触发接线）。
import { required } from './required';
import { rustCommandSource } from './rust-command-source';
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { shellSource, shellSources, withOptionalCtx } from './shell-sources';
import {
  endpointProblem, findPreset, publicBaseUrlProblem, regionAfterPresetSwitch,
  S3_PRESET_ORDER, S3_PROVIDER_PRESETS,
} from '../src/markdown-view/s3-presets';
import { yieldToBrowser } from '../src/common/yield';

const {
  imageHostConfigOf,
  imageHostEnabled,
  imageIngestPlan,
  buildObjectKey,
  buildPublicUrl,
  encodePath,
  escapeAlt,
  imageMarkdown,
  findImageRefRange,
  localImageRefAt,
  mimeOfPath,
  sanitizeName,
  bytesToBase64,
  createUploader,
  hostOf,
  fetchRemoteDataUrl,
  resolveRemoteImages,
  readImageFile,
  MIME_EXT,
  MAX_UPLOAD_BYTES,
  UPLOAD_CONCURRENCY,
  UploadError,
} = await import('../src/markdown-view/imagehost');

const CFG = (over: Record<string, unknown> = {}): ReturnType<typeof imageHostConfigOf>['cfg'] =>
  imageHostConfigOf({
    s3Endpoint: 'https://s3.example.local',
    s3Region: 'cn-north-1',
    s3Bucket: 'ZiEdit-bucket',
    publicBaseUrl: 'https://cdn.example.local',
    ...over,
  }).cfg;


describe('Markdown 图片拖放', () => {
  it('替代文字和图片路径相同，只识别括号中的路径', async () => {
    const { EditorState } = await import('@codemirror/state');
    const doc = '![a.png](a.png)';
    const at = (anchor: number) => localImageRefAt({
      state: EditorState.create({ doc, selection: { anchor } }),
    } as import('@codemirror/view').EditorView);
    expect(at(10)).toEqual({ ref: 'a.png', from: 9 });
    expect(at(3)).toBeNull();
  });

  it('直接启动即时渲染，未加载图床模块也能识别拖入的图片', async () => {
    const { viewModules } = await import('../src/shell/view-modules');
    expect(viewModules.imagehostMod).toBeNull();
    expect(viewModules.mimeOfPath('shot.PNG')).toBe('image/png');
    expect(viewModules.mimeOfPath('doc.md')).toBeNull();
  });

  it('加载拖图模块期间切换标签，不把图片交给新文档', async () => {
    const { ensureImagehost } = await import('../src/shell/view-modules');
    await ensureImagehost();
    const { createDocumentSessionService } = await import('../src/shell/document-session-service');
    const ingest = await import('../src/shell/image-ingest');
    const create = ingest.createImageIngest;
    const drop = vi.fn(() => true);
    const spy = vi.spyOn(ingest, 'createImageIngest').mockImplementation(ctx => ({ ...create(ctx), dropImagesIntoMd: drop }));
    let tab = { path: 'a.md', route: 'text', language: 'Markdown' };
    const state = { activeTab: () => tab, currentMarkdown: { path: tab.path, kernel: { editable: true, view: {} } } };
    try {
      const docs = createDocumentSessionService({ state } as unknown as import('../src/shell/app').Workbench);
      expect(docs.dropImagesIntoMd(['shot.png'])).toBe(true);
      tab = { ...tab, path: 'b.md' };
      state.currentMarkdown = { path: tab.path, kernel: { editable: true, view: {} } };
      await vi.waitFor(() => expect(spy).toHaveBeenCalledOnce());
      expect(docs.dropImagesIntoMd(['second.png'])).toBe(true);
      await vi.waitFor(() => expect(drop).toHaveBeenCalledWith(['second.png']));
      expect(drop).toHaveBeenCalledOnce();
    } finally { spy.mockRestore(); }
  });
});

describe('009/007 AC-29 图片请求归属与重试', () => {
  it('同一缓存 DOM 请求失败后，下一次重渲可以重试', async () => {
    const root = document.createElement('div');
    const img = document.createElement('img');
    const url = 'https://cdn.example.local/dom-retry.png';
    img.src = url;
    root.append(img);
    const get = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ mime: 'image/png', dataBase64: 'AA==' });
    resolveRemoteImages(root, 'https://cdn.example.local', get);
    await yieldToBrowser();
    resolveRemoteImages(root, 'https://cdn.example.local', get);
    await yieldToBrowser();
    expect(get).toHaveBeenCalledTimes(2);
    expect(img.src).toBe('data:image/png;base64,AA==');
  });

  it.each(['reference', 'lifecycle'])('%s 变化后迟到请求不能覆盖图片', async kind => {
    const root = document.createElement('div');
    const img = document.createElement('img');
    const url = `https://cdn.example.local/late-${kind}.png`;
    img.src = url;
    root.append(img);
    let current = true;
    let finish!: (r: { mime: string; dataBase64: string }) => void;
    resolveRemoteImages(root, 'https://cdn.example.local', () => new Promise(r => { finish = r; }), () => current);
    if (kind === 'reference') img.src = 'data:image/png;base64,BB==';
    else current = false;
    finish({ mime: 'image/png', dataBase64: 'AA==' });
    await yieldToBrowser();
    expect(img.src).toBe(kind === 'reference' ? 'data:image/png;base64,BB==' : url);
  });
});

describe('009 AC-1 配置与启用开关', () => {
  it('缺省值：模板 {date}/{hash}、path 风格、明文豁免关、启用默认关', () => {
    const { cfg } = imageHostConfigOf({});
    expect(cfg.s3NameTemplate).toBe('{date}/{hash}');
    expect(cfg.s3AddressStyle).toBe('path');
    expect(cfg.s3AllowInsecure).toBe(false);
    expect('s3Credentials' in cfg).toBe(false);
    expect(imageHostEnabled({})).toBe(false);
    expect(imageHostEnabled({ imageHostEnabled: true })).toBe(true);
  });

  it('缺必填字段列名（E6001 呈现用）；齐全则空', () => {
    const none = imageHostConfigOf({});
    expect(none.missing.sort()).toEqual(['s3Bucket', 's3Endpoint', 's3Region']);
    const full = imageHostConfigOf({ s3Endpoint: 'https://e', s3Region: 'r', s3Bucket: 'b' });
    expect(full.missing).toEqual([]);
  });

  it('旧版残留凭据字段不进入前端配置（凭据归后端保险库）', () => {
    const { cfg } = imageHostConfigOf({
      s3Endpoint: 'https://e', s3Region: 'r', s3Bucket: 'b',
      s3Credentials: { accessKeyId: 'AK', secretAccessKey: 'SK' },
    });
    expect(cfg).not.toHaveProperty('s3Credentials');
  });
});

describe('009 规则 4 imageIngestPlan（判决单一函数）', () => {
  it('未启用 → local（本地保存不依赖图床）', () => {
    expect(imageIngestPlan({ enabled: false })).toBe('local');
    expect(imageIngestPlan({ enabled: false, pasteAction: 'auto' })).toBe('local');
    expect(imageIngestPlan({ enabled: false, pasteAction: 'ask' })).toBe('local');
    expect(imageIngestPlan({ enabled: false, pasteAction: 'upload' })).toBe('local');
    expect(imageIngestPlan({ enabled: false, pasteAction: 'local' })).toBe('local');
  });

  it('默认与旧 ask 智能上传；显式动作直连跳过弹窗', () => {
    expect(imageIngestPlan({ enabled: true })).toBe('upload');
    expect(imageIngestPlan({ enabled: true, pasteAction: 'auto' })).toBe('upload');
    expect(imageIngestPlan({ enabled: true, pasteAction: 'ask' })).toBe('upload');
    expect(imageIngestPlan({ enabled: true, pasteAction: 'upload' })).toBe('upload');
    expect(imageIngestPlan({ enabled: true, pasteAction: 'local' })).toBe('local');
  });
});

describe('009 规则 5 命名与 URL', () => {
  it('对象键 = 前缀 + 模板展开 + 扩展名（{hash} 取 12 位）', () => {
    const key = buildObjectKey({ s3Prefix: 'img/', s3NameTemplate: '{date}/{hash}' }, {
      date: '2026-10-17', hash: 'abcdef1234567890', mime: 'image/png',
    });
    expect(key).toBe('img/2026-10-17/abcdef123456.png');
  });

  it('{name} 取净化 stem（剥扩展名与非法字符，空则 image）', () => {
    const key = buildObjectKey({ s3Prefix: '', s3NameTemplate: '{name}-{hash}' }, {
      date: '2026-10-17', hash: '000000000001', name: 'D:\\截图\\A.png', mime: 'image/jpeg',
    });
    expect(key).toBe('A-000000000001.jpg');
    const spaced = buildObjectKey({ s3Prefix: '', s3NameTemplate: '{name}' }, {
      date: 'd', hash: 'h', name: 'My Shot.png', mime: 'image/png',
    });
    expect(spaced).toBe('My Shot.png');
    const fallback = buildObjectKey({ s3Prefix: '', s3NameTemplate: '{name}' }, {
      date: 'd', hash: 'h', name: '???', mime: 'image/gif',
    });
    expect(fallback).toBe('image.gif');
    expect(sanitizeName(undefined)).toBe('image');
  });

  it('encodePath：保留集外全 %XX 大写（与 Rust uri_encode 同字符集）；基址剥尾斜杠', () => {
    expect(encodePath('a b/截.png')).toBe('a%20b/%E6%88%AA.png');
    expect(encodePath('A-z0._~_/')).toBe('A-z0._~_/');
    expect(buildPublicUrl('https://cdn.example.local//', 'img/a b.png')).toBe('https://cdn.example.local/img/a%20b.png');
  });
});

describe('009 规则 6 插入片段与转义', () => {
  it('alt 转义 \\ [ ] < >；imageMarkdown 组装', () => {
    expect(escapeAlt('a[b]<c>\\d')).toBe('a\\[b\\]\\<c\\>\\\\d');
    expect(imageMarkdown('shot', 'https://cdn/x.png')).toBe('![shot](https://cdn/x.png)');
    expect(imageMarkdown('a[b]', 'https://cdn/x.png')).toBe('![a\\[b\\]](https://cdn/x.png)');
  });
});

describe('009 规则 4③ findImageRefRange（上传后回填定位）', () => {
  it('原样命中与 preferFrom 精确定位', () => {
    const text = '![a](./x.png)\n\n![b](./y.png "题")\n';
    expect(findImageRefRange(text, './x.png')).toEqual({ from: 5, to: 12 });
    expect(findImageRefRange(text, './y.png')).toEqual({ from: 20, to: 27 });
    // preferFrom 优先：同名引用取光标处
    const dup = '![a](./x.png)\n![b](./x.png)\n';
    expect(findImageRefRange(dup, './x.png', 19)).toEqual({ from: 19, to: 26 });
  });
  it('渲染面编码引用按解码写法命中中文/空格路径', () => {
    const text = '![图](./图片/a b.png)\n';
    expect(findImageRefRange(text, './%E5%9B%BE%E7%89%87/a%20b.png')).toEqual({ from: 5, to: 5 + './图片/a b.png'.length });
  });
  it('角括号形式命中并剥除括号', () => {
    const text = '![图](<./a b.png>)\n';
    expect(findImageRefRange(text, './a%20b.png')).toEqual({ from: 6, to: 6 + './a b.png'.length });
  });
  it('终结符守卫不误配前缀相同的其他引用；找不到返回 null', () => {
    expect(findImageRefRange('![a](./x.png.bak)\n', './x.png')).toBeNull();
    expect(findImageRefRange('正文无图\n', './x.png')).toBeNull();
  });
});

describe('009 规则 3 扩展名单源', () => {
  it('mimeOfPath：五扩展正反查；BMP、avif 与其它非图片 null（上传白名单前后端统一，不含 BMP）', () => {
    expect(Object.keys(MIME_EXT).sort()).toEqual(
      ['image/gif', 'image/jpeg', 'image/png', 'image/svg+xml', 'image/webp'].sort()
    );
    expect(mimeOfPath('/x/a.bmp')).toBeNull();
    expect(mimeOfPath('E:\\a\\b\\c.PNG')).toBe('image/png');
    expect(mimeOfPath('/x/shot.jpeg')).toBe('image/jpeg');
    expect(mimeOfPath('/x/a.svg')).toBe('image/svg+xml');
    expect(mimeOfPath('/x/a.avif')).toBeNull();
    expect(mimeOfPath('/x/a.txt')).toBeNull();
    expect(mimeOfPath('noext')).toBeNull();
  });

  it('readImageFile：MIME 优先（截图工具 image/png + 文件名 .jpg 错位以 MIME_EXT 认可为准）', async () => {
    const f = new File([new Uint8Array([1, 2, 3])], 'shot.jpg', { type: 'image/png' });
    const r = await readImageFile(f);
    expect(r.mime).toBe('image/png');
    expect(r.name).toBe('shot.jpg');
    expect(Array.from(r.bytes)).toEqual([1, 2, 3]);
  });
});

describe('009 规则 7/8 上传器（put 替身，零网络）', () => {
  // 注入哈希：长度落在前 12 位（hash12 互异），供去重/队列测试区分内容
  const hashByLen = async (b: Uint8Array): Promise<string> =>
    b.length.toString(16).padStart(12, '0').padEnd(64, '0');

  it('AC-3 同内容并发合并：同哈希两次并发 → 单次 put；后到 deduped', async () => {
    const puts: number[] = [];
    const gate = Promise.withResolvers<void>();
    const u = createUploader({
      put: async () => { puts.push(1); await gate.promise; return { status: 200, etag: 'E1' }; },
      hashHex: hashByLen,
    });
    const bytes = new Uint8Array(10);
    const jobs = [u.upload(bytes, 'image/png', 'a.png', CFG()), u.upload(bytes, 'image/png', 'b.png', CFG())];
    // 等两个上传合并到同一个在途 put
    await vi.waitFor(() => expect(puts).toHaveLength(1));
    expect(puts.length).toBe(1);
    gate.resolve();
    const [a, b] = await Promise.all(jobs);
    expect(puts.length).toBe(1);
    // 日期 = 本地今日（未注入 now）；键尾 = 长度哈希 12 位
    expect(a.url.startsWith('https://cdn.example.local/')).toBe(true);
    expect(a.url.endsWith('/00000000000a.png')).toBe(true);
    expect(b.url).toBe(a.url);
    expect(a.deduped).toBe(false);
    expect(b.deduped).toBe(true);
    // 会话内已完成复用：再传同内容不再发 put
    const c = await u.upload(bytes, 'image/png', 'c.png', CFG());
    expect(puts.length).toBe(1);
    expect(c.deduped).toBe(true);
  });

  it('不同内容同键幂等（{hash} 同 → PUT 覆盖自身，etag 更新）', async () => {
    let etagSeq = 0;
    const u = createUploader({
      put: async () => ({ status: 200, etag: `E${++etagSeq}` }),
      hashHex: async () => 'f'.repeat(64),
    });
    const a = await u.upload(new Uint8Array(4), 'image/png', undefined, CFG());
    // 第二次走已完成复用分支（规则 8 会话内结果复用，不发新 put）
    const b = await u.upload(new Uint8Array(6), 'image/png', undefined, CFG());
    expect(a.key).toBe(b.key);
    expect(b.etag).toBe('E1');
  });

  it('规则 7 队列 ≤2 并发（4 个不同内容）', async () => {
    let active = 0;
    let peak = 0;
    let started = 0;
    const gates = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
    const u = createUploader({
      put: async () => {
        const gate = required(gates[started++]);
        active++;
        peak = Math.max(peak, active);
        await gate.promise;
        active--;
        return { status: 200, etag: null };
      },
      hashHex: hashByLen,
      now: () => new Date(2026, 9, 17),
    });
    const cfg = CFG();
    const jobs = [4, 5, 6, 7].map(n => u.upload(new Uint8Array(n), 'image/png', undefined, cfg));
    // 等首批两个 put 同时在途
    await vi.waitFor(() => expect(started).toBe(2));
    expect(active).toBe(2);
    gates[0].resolve();
    gates[1].resolve();
    // 首批释放后等后两个 put 进入队列
    await vi.waitFor(() => expect(started).toBe(4));
    expect(peak).toBe(2);
    gates[2].resolve();
    gates[3].resolve();
    await Promise.all(jobs);
    expect(peak).toBe(UPLOAD_CONCURRENCY);
    expect(UPLOAD_CONCURRENCY).toBe(2);
  });

  it('AC-8 E6003 超 20MB 上传前拒绝（不发起 put）；E6001 不支持的 mime', async () => {
    const put = vi.fn(async () => ({ status: 200, etag: null }));
    const u = createUploader({ put, hashHex: hashByLen });
    const big = new Uint8Array(MAX_UPLOAD_BYTES + 1);
    await expect(u.upload(big, 'image/png', 'x.png', CFG())).rejects.toMatchObject({ code: 'E6003' });
    await expect(u.upload(new Uint8Array(4), 'application/zip', 'x.zip', CFG())).rejects.toMatchObject({ code: 'E6001' });
    expect(put).not.toHaveBeenCalled();
  });

  it('BMP 在前端即拒绝；公网基址为空或不合法时不发起请求（与后端同一口径）', async () => {
    const put = vi.fn(async () => ({ status: 200, etag: null }));
    const u = createUploader({ put, hashHex: hashByLen });
    await expect(u.upload(new Uint8Array(4), 'image/bmp', 'x.bmp', CFG())).rejects.toMatchObject({ code: 'E6001' });
    for (const base of ['', '   ', 'cdn.example.com', 'ftp://cdn.example.com', 'javascript:alert(1)']) {
      await expect(u.upload(new Uint8Array(4), 'image/png', 'x.png', CFG({ publicBaseUrl: base })))
        .rejects.toMatchObject({ code: 'E6001', message: 'public-base-url' });
    }
    expect(put).not.toHaveBeenCalled();
  });

  it('后端改写了输出格式时（旋转 WebP 摆正转 PNG），公开地址指向返回的实际对象键', async () => {
    const put = vi.fn(async () => ({ status: 200, etag: 'ET', key: '2026-10-17/000000000002.png' }));
    const u = createUploader({ put, hashHex: hashByLen, now: () => new Date(2026, 9, 17) });
    const out = await u.upload(new Uint8Array([104, 105]), 'image/webp', 'shot.webp', CFG());
    expect(put).toHaveBeenCalledTimes(1);
    expect(out.key).toBe('2026-10-17/000000000002.png');
    expect(out.url).toBe('https://cdn.example.local/2026-10-17/000000000002.png');
    // 后端不返回键（未改写格式）时仍按请求键拼地址
    const plain = createUploader({ put: async () => ({ status: 200, etag: null }), hashHex: hashByLen, now: () => new Date(2026, 9, 17) });
    expect((await plain.upload(new Uint8Array([104, 105]), 'image/webp', 'shot.webp', CFG())).url)
      .toBe('https://cdn.example.local/2026-10-17/000000000002.webp');
  });

  it('E6xxx 错误串包装（Rust 前缀透传；非 E6 串归 E6004 兜底）', async () => {
    const u = createUploader({
      put: async () => { throw new Error('E6005:404:NoSuchBucket'); },
      hashHex: hashByLen,
    });
    await expect(u.upload(new Uint8Array(4), 'image/png', undefined, CFG())).rejects.toBeInstanceOf(UploadError);
    await expect(u.upload(new Uint8Array(5), 'image/png', undefined, CFG())).rejects.toMatchObject({ code: 'E6005' });
    const u2 = createUploader({
      put: async () => { throw new Error('boom'); },
      hashHex: hashByLen,
    });
    await expect(u2.upload(new Uint8Array(6), 'image/png', undefined, CFG())).rejects.toMatchObject({ code: 'E6004' });
  });

  it('put 请求体：只传键 / 内容 base64 / 内容类型，端点与凭据由后端自读', async () => {
    const requests: Record<string, unknown>[] = [];
    const u = createUploader({
      put: async req => { requests.push({ ...req }); return { status: 200, etag: 'ET' }; },
      hashHex: hashByLen,
      now: () => new Date(2026, 9, 17),
    });
    const out = await u.upload(new Uint8Array([104, 105]), 'image/png', 'shot.png', CFG({ s3AddressStyle: 'virtual-host', s3AllowInsecure: true }));
    const seen = required(requests[0]);
    expect(seen.key).toBe('2026-10-17/000000000002.png');
    expect(seen.contentBase64).toBe(bytesToBase64(new Uint8Array([104, 105])));
    expect(seen.contentType).toBe('image/png');
    expect(Object.keys(seen).sort()).toEqual(['contentBase64', 'contentType', 'key']);
    for (const leaked of ['endpoint', 'region', 'bucket', 'accessKeyId', 'secretAccessKey', 'addressStyle', 'allowInsecure']) {
      expect(seen).not.toHaveProperty(leaked);
    }
    expect(out.key).toBe(seen.key);
  });
});

describe('009 base64 分块', () => {
  it('已知向量 + 超块路径（>0x8000）', () => {
    expect(bytesToBase64(new Uint8Array([104, 101, 108, 108, 111]))).toBe('aGVsbG8=');
    const big = new Uint8Array(0x8000 + 17);
    for (let i = 0; i < big.length; i++) big[i] = i % 251;
    const dec = atob(bytesToBase64(big));
    expect(dec.length).toBe(big.length);
    expect(dec.charCodeAt(big.length - 1)).toBe(big[big.length - 1]);
  });
});

describe('009 规则 10 渲染面远程图回填', () => {
  const mkImg = (src: string): HTMLImageElement => {
    const img = document.createElement('img');
    img.setAttribute('src', src);
    return img;
  };

  it('host 全等过滤：仅图床基址 host 取回，其余 host 与 data: 不碰（AC-12 零请求）', async () => {
    const root = document.createElement('div');
    const good = mkImg('https://cdn.example.local/a.png');
    const other = mkImg('https://evil.example.local/a.png');
    const inline = mkImg('data:image/png;base64,xx');
    root.append(good, other, inline);
    const gets: string[] = [];
    const response = Promise.withResolvers<{ mime: string; dataBase64: string; cached: boolean }>();
    resolveRemoteImages(root, 'https://cdn.example.local', async url => {
      gets.push(url);
      return response.promise;
    });
    // 等仅归属图床的请求发出，再释放回填
    await vi.waitFor(() => expect(gets).toEqual(['https://cdn.example.local/a.png']));
    response.resolve({ mime: 'image/png', dataBase64: 'AA==', cached: false });
    await vi.waitFor(() => expect(good.src.startsWith('data:image/png;base64,')).toBe(true));
    expect(gets).toEqual(['https://cdn.example.local/a.png']);
    expect(good.src.startsWith('data:image/png;base64,')).toBe(true);
    expect(good.dataset.mdSrc).toBe('https://cdn.example.local/a.png');
    expect(other.getAttribute('src')).toBe('https://evil.example.local/a.png');
    expect(inline.getAttribute('src')).toBe('data:image/png;base64,xx');
  });

  it('端口参与全等；幂等标记二次不再请求', async () => {
    const root = document.createElement('div');
    const img = mkImg('https://cdn.example.local:8443/a.png');
    root.append(img);
    let calls = 0;
    const response = Promise.withResolvers<{ mime: string; dataBase64: string }>();
    const getImage = async (): Promise<{ mime: string; dataBase64: string }> => {
      calls++;
      return response.promise;
    };
    resolveRemoteImages(root, 'https://cdn.example.local:8443', getImage);
    resolveRemoteImages(root, 'https://cdn.example.local:8443', getImage); // 同步二连（首帧双渲染）
    // 等同步双渲染去重为一次请求，再释放回填
    await vi.waitFor(() => expect(calls).toBe(1));
    response.resolve({ mime: 'image/png', dataBase64: 'AA==' });
    await vi.waitFor(() => expect(img.src).toBe('data:image/png;base64,AA=='));
    expect(calls).toBe(1);
    // 非图床基址（端口不同）不取
    const root2 = document.createElement('div');
    root2.append(mkImg('https://cdn.example.local:8443/a.png'));
    resolveRemoteImages(root2, 'https://cdn.example.local', getImage);
    await yieldToBrowser();
    expect(calls).toBe(1);
  });

  it('失败静默：src 保留原样；缓存逐出 → 重渲自然重试（规则 10 口径）', async () => {
    const url = 'https://cdn.example.local/fail-1.png';
    let calls = 0;
    const getImage = async (): Promise<{ mime: string; dataBase64: string }> => {
      calls++;
      throw new Error('E6004:connect:x');
    };
    const p1 = fetchRemoteDataUrl(url, 'https://cdn.example.local', getImage);
    await expect(p1).rejects.toThrow();
    // 逐出后再次取 → 重新发起（受去重约束指 in-flight 内）
    await expect(fetchRemoteDataUrl(url, 'https://cdn.example.local', getImage)).rejects.toThrow();
    expect(calls).toBe(2);
    const root = document.createElement('div');
    const img = mkImg(url);
    root.append(img);
    resolveRemoteImages(root, 'https://cdn.example.local', getImage);
    await yieldToBrowser();
    expect(img.getAttribute('src')).toBe(url); // 失败不打断渲染、原 src 保留（CSP 占位）
    expect(calls).toBe(3);
  });

  it('in-flight 去重：同 URL 并发只发一次', async () => {
    const url = 'https://cdn.example.local/dedupe-1.png';
    let calls = 0;
    const response = Promise.withResolvers<{ mime: string; dataBase64: string }>();
    const getImage = async (): Promise<{ mime: string; dataBase64: string }> => {
      calls++;
      return response.promise;
    };
    const pendingA = fetchRemoteDataUrl(url, 'https://cdn.example.local', getImage);
    const pendingB = fetchRemoteDataUrl(url, 'https://cdn.example.local', getImage);
    // 两个调用都已发起，仍只能有一个在途请求
    expect(calls).toBe(1);
    response.resolve({ mime: 'image/png', dataBase64: 'AA==' });
    const [a, b] = await Promise.all([pendingA, pendingB]);
    expect(calls).toBe(1);
    expect(a).toBe(b);
    expect(a).toBe('data:image/png;base64,AA==');
  });

  it('hostOf：小写 + 显式端口；非 http(s)/非法返回 null', () => {
    expect(hostOf('https://CDN.Example.LOCAL/a')).toBe('cdn.example.local');
    expect(hostOf('http://x.example:8080/a')).toBe('x.example:8080');
    expect(hostOf('asset://localhost/E%3A%5Ca.png')).toBeNull();
    expect(hostOf('not a url')).toBeNull();
  });
});

// ── 源契约锁（结构与边界不回归：命令注册 / 依赖收口 / CSP 零变更 / app 三触发接线） ──

const read = (p: string): string => readFileSync(resolvePath(__dirname, p), 'utf8');

describe('009 源契约锁', () => {
  it('lib.rs：两条出网命令 + 图片落盘辅助均注册（网络例外边界 = 仅此三条）', () => {
    const lib = read('../src-tauri/src/lib.rs');
    for (const cmd of ['commands::s3::s3_put_object', 'commands::s3::s3_get_image', 'commands::misc::image_write']) {
      expect(lib).toContain(cmd);
    }
  });

  it('Cargo.toml：reqwest 收口（default-features=false + rustls-no-provider，无原生 TLS、不自带加密 provider）', () => {
    const toml = read('../src-tauri/Cargo.toml');
    expect(toml).toMatch(/reqwest\s*=\s*\{\s*version\s*=\s*"0\.13"\s*,\s*default-features\s*=\s*false\s*,\s*features\s*=\s*\[\s*"rustls-no-provider"\s*\]/);
  });

  it('CSP 仅 img-src 增加获批的 HTTP(S) 图片来源（006 安全例外）', () => {
    const conf = read('../src-tauri/tauri.conf.json');
    const m = /img-src [^;]*/.exec(conf);
    expect(m?.[0]).toBe("img-src 'self' data: asset: http://asset.localhost http://zasset.localhost zasset: zasset://localhost https: http:");
  });

  it('壳层三触发接线：贴图/拖入拦截、右键（源码光标）、PM 图片上传回调与「上传中…」格', () => {
    // 壳层拆分（006 T068–T070）：拖放入稿的监听在 app.ts；入稿执行体归 image-ingest；PM 面图片选项归 view-router，
    // 右键归 shell-menus，状态格归 statusbar。旧 CM6 即时渲染的 onUploadImage 回调已随该实现退役（T072）。
    const app = shellSource('global-events');
    const router = shellSource('adapters/text-markdown-adapters');
    const ingest = shellSource('image-ingest');
    expect(app).toContain('clipboardImageOf(dt)');
    expect(app).toContain('dropImagesIntoMd(paths)');
    // 统一 PM 面：图片节点的上传由 NodeView 经内核 images.uploadImage 走同一上传核心（字节 / MIME / 名称 → 公开 URL）
    expect(router).toMatch(withOptionalCtx('uploadImage: async source => ctx.docs.uploadForUrl(source.bytes, source.mime, source.name)'));
    expect(router).toMatch(withOptionalCtx('allowRemoteImages: () => ctx.state.settings.mdAllowRemoteImages === true'));
    expect(shellSource('shell-menus')).toMatch(withOptionalCtx('ctx.docs.localImageRefAt(v.view)'));
    // 分屏已退役（US1 T021）：不再有「分屏渲染图」右键上传入口；统一 PM 面的图片上传入口
    // 由图片 NodeView 承载（US3 T036），严格只读的渲染预览下一切写路径被拒（contracts/markdown-editor.md §2）
    for (const src of shellSources()) expect(src).not.toContain('mdSplitRenderedText');
    expect(shellSource('statusbar')).toMatch(withOptionalCtx('const uploadCell = ctx.state.uploadActive > 0'));
    expect(ingest).toContain('imageIngestPlan({');
    expect(ingest).toContain('askImageIngest');
  });

  it('工具独立面板：预设、零明文凭据输入、保险库状态与测试连接入口', () => {
    // 图床专项面板随 006 T068 归 app-dialogs；菜单入口结构仍在 app.ts。
    const app = shellSource('menu-layout');
    const dialogs = shellSource('app-dialogs');
    for (const src of shellSources()) expect(src).not.toContain("card('set.grpImageHost'");
    expect(dialogs).toContain('function openImageHost(');
    expect(app).toContain("action: 'tools.imageHost'");
    expect(dialogs).toContain("ihAk.type = 'password'");
    expect(dialogs).toContain("ihSk.type = 'password'");
    expect(dialogs).toContain('s3CredentialsSave(ak, sk)');
    expect(dialogs).toContain('s3CredentialsStatus()');
    expect(dialogs).toContain('s3CredentialsClear()');
    expect(dialogs).toContain('s3TestConnection()');
  });

  it('凭据归后端保险库：设置落盘不含凭据，启动时剔除旧版明文字段', () => {
    const app = shellSource('boot-sequence');
    expect(shellSource('workbench-state')).toContain('settingsSave as settingsSaveRaw');
    expect(app).toContain("const hadLegacyS3Credentials = 's3Credentials' in legacySettings;");
    expect(app).toContain('delete legacySettings.s3Credentials;');
    // 启动时的这一次落盘同时承担三件事：清除旧版明文凭据、把旧配置的默认打开形态一次性迁移回正、把表格深色表头一次性迁回柔和表头
    expect(app).toContain('if (legacySettingsMigration.shouldPersist || hadLegacyS3Credentials) workbench.state.saveSettings(workbench.state.settings);');
    for (const src of shellSources()) expect(src).not.toContain('settingsSaveRaw(settings)');
  });

  it('Settings 契约：图床平铺键齐全（含预设、剥离元数据与粘贴动作）', () => {
    const ipc = read('../src/common/ipc.ts');
    for (const key of [
      'imageHostEnabled?', 's3Endpoint?', 's3Region?', 's3Bucket?', 'publicBaseUrl?',
      's3Prefix?', 's3NameTemplate?', 's3AddressStyle?', 's3AllowInsecure?', 's3StripMetadata?',
      's3ProviderPreset?', 'pasteImageAction?',
    ]) {
      expect(ipc).toContain(key);
    }
    expect(ipc).not.toContain('s3Credentials?:');
  });

  it('i18n：ctx.uploadImage 与 ih.* / set.ih* 双语键', () => {
    // i18n 按语种拆包：zh 键在 i18n/zh-CN.ts，en 键在 i18n/en-US.ts
    const zh = read('../src/common/i18n/zh-CN.ts');
    const en = read('../src/common/i18n/en-US.ts');
    expect(zh).toContain("'ctx.uploadImage': '上传图片到图床'");
    expect(zh).toContain("'ih.uploading': '上传中…'");
    expect(zh).toContain("'act.imageHost': '图床…'");
    expect(en).toContain("'act.imageHost': 'Image host…'");
    expect(en).toContain("'ctx.uploadImage': 'Upload image to image host'");
    expect(en).toContain("'ih.uploading': 'Uploading…'");
  });
});

describe('五家服务商预设与协议边界', () => {
  const readText = (rel: string): string => readFileSync(resolvePath(rel), 'utf8');

  it('预设顺序与各家的官方 S3 兼容端点、默认 Region、寻址风格、明文豁免', () => {
    expect(S3_PRESET_ORDER).toEqual(['s3', 'oss', 'cos', 'r2', 'minio', 'custom']);
    const byId = Object.fromEntries(S3_PROVIDER_PRESETS.map(p => [p.id, p]));
    expect(byId.s3).toMatchObject({ endpointPlaceholder: 'https://s3.us-east-1.amazonaws.com', defaultRegion: 'us-east-1', defaultAddressStyle: 'virtual-host', allowInsecureDefault: false });
    // 阿里云 OSS：S3 兼容端点带 s3. 前缀，Region 不带 oss- 前缀
    expect(byId.oss).toMatchObject({ endpointPlaceholder: 'https://s3.oss-cn-hangzhou.aliyuncs.com', defaultRegion: 'cn-hangzhou', defaultAddressStyle: 'virtual-host', allowInsecureDefault: false });
    expect(byId.oss.defaultRegion).not.toMatch(/^oss-/);
    // 腾讯云 COS：桶名须含 APPID 后缀
    expect(byId.cos).toMatchObject({ endpointPlaceholder: 'https://cos.ap-guangzhou.myqcloud.com', defaultRegion: 'ap-guangzhou', defaultAddressStyle: 'virtual-host', bucketPlaceholder: 'mybucket-1250000000' });
    expect(byId.r2).toMatchObject({ endpointPlaceholder: 'https://<account-id>.r2.cloudflarestorage.com', defaultRegion: 'auto', defaultAddressStyle: 'path', allowInsecureDefault: false });
    expect(byId.minio).toMatchObject({ endpointPlaceholder: 'https://minio.example.com:9000', defaultRegion: 'us-east-1', defaultAddressStyle: 'path', allowInsecureDefault: true });
    expect(byId.custom).toMatchObject({ endpointPlaceholder: 'https://s3.example.com', defaultRegion: 'us-east-1', defaultAddressStyle: 'path', allowInsecureDefault: false });
    for (const preset of S3_PROVIDER_PRESETS) expect(typeof preset.hintKey, preset.id).toBe('string');
    expect(findPreset('no-such-preset').id).toBe('custom');
    expect(findPreset(undefined).id).toBe('custom');
  });

  /** 取某预设对给定参数生成的策略文本；该服务商没有 JSON 策略时直接判失败 */
  const policyOf = (id: 's3' | 'oss' | 'cos' | 'minio' | 'custom', ctx: Parameters<NonNullable<(typeof S3_PROVIDER_PRESETS)[number]['policyExample']>>[0]): string => {
    const build = findPreset(id).policyExample;
    if (!build) throw new Error(`${id} has no policy example`);
    return build(ctx);
  };

  it('Amazon S3 / MinIO / 自定义：IAM 策略两条 Statement（桶级 ListBucket + 对象前缀 PutObject / GetObject）', () => {
    for (const id of ['s3', 'minio', 'custom'] as const) {
      const policy = JSON.parse(policyOf(id, { bucket: 'my-bucket', prefix: '/img/', region: 'us-east-1' }));
      expect(policy.Version, id).toBe('2012-10-17');
      expect(policy.Statement, id).toEqual([
        { Sid: 'ZiEditListBucket', Effect: 'Allow', Action: 's3:ListBucket', Resource: 'arn:aws:s3:::my-bucket' },
        { Sid: 'ZiEditImageHost', Effect: 'Allow', Action: ['s3:PutObject', 's3:GetObject'], Resource: 'arn:aws:s3:::my-bucket/img/*' },
      ]);
      // 只授权单桶单前缀：没有删桶、改策略、列举全部桶等权限
      expect(JSON.stringify(policy), id).not.toMatch(/Delete|PutBucketPolicy|ListAllMyBuckets/);
    }
  });

  it('阿里云 OSS：RAM 策略（Version 1、acs:oss 资源、oss:* 动作），不含 AWS 的 arn:aws:s3', () => {
    const text = policyOf('oss', { bucket: 'my-bucket', prefix: 'img', region: 'cn-hangzhou' });
    expect(text).not.toContain('arn:aws:s3');
    expect(text).not.toContain('s3:');
    expect(JSON.parse(text)).toEqual({
      Version: '1',
      Statement: [
        { Effect: 'Allow', Action: ['oss:GetBucketInfo', 'oss:ListObjects'], Resource: 'acs:oss:*:*:my-bucket' },
        { Effect: 'Allow', Action: ['oss:PutObject', 'oss:GetObject'], Resource: 'acs:oss:*:*:my-bucket/img/*' },
      ],
    });
  });

  it('腾讯云 COS：CAM 策略 2.0，资源六段式带区域与 APPID（APPID 取桶名后缀）', () => {
    const policy = JSON.parse(policyOf('cos', { bucket: 'img-1250000000', prefix: 'img', region: 'ap-guangzhou' }));
    expect(policy).toEqual({
      version: '2.0',
      statement: [
        { effect: 'allow', action: ['name/cos:HeadBucket'], resource: 'qcs::cos:ap-guangzhou:uid/1250000000:img-1250000000' },
        { effect: 'allow', action: ['name/cos:PutObject', 'name/cos:GetObject'], resource: 'qcs::cos:ap-guangzhou:uid/1250000000:img-1250000000/img/*' },
      ],
    });
    expect(JSON.stringify(policy)).not.toContain('arn:aws');
  });

  it('Cloudflare R2 不给 JSON 策略：面板在同一个折叠区给控制台令牌指引', () => {
    expect(findPreset('r2').policyExample).toBeUndefined();
    const dialogs = shellSource('app-dialogs');
    expect(dialogs).toContain("$t('ih.policyR2')");
    for (const lang of ['zh-CN', 'en-US']) {
      expect(readText(`src/common/i18n/${lang}.ts`)).toMatch(/'ih\.policyR2': '[^']*(Object Read & Write)[^']*'/);
    }
  });

  it('预设切换的区域联动：区域为空、或仍是上一预设的默认区域时跟随新预设；用户改过的区域保留', () => {
    const aws = findPreset('s3'), oss = findPreset('oss');
    expect(regionAfterPresetSwitch('', aws, oss)).toBe('cn-hangzhou');
    expect(regionAfterPresetSwitch('  ', aws, oss)).toBe('cn-hangzhou');
    expect(regionAfterPresetSwitch('us-east-1', aws, oss)).toBe('cn-hangzhou');
    expect(regionAfterPresetSwitch('ap-southeast-1', aws, oss)).toBe('ap-southeast-1');
    // 上一预设的默认区域恰好等于新预设的默认区域时结果不变
    expect(regionAfterPresetSwitch('auto', findPreset('r2'), findPreset('r2'))).toBe('auto');
    const dialogs = shellSource('app-dialogs');
    expect(dialogs).toContain('ihRegion.value = regionAfterPresetSwitch(ihRegion.value, appliedPreset, preset);');
    // 切换预设时同步刷新端点 / 桶名 / 公网基址占位、填写要点、寻址风格、明文豁免与策略
    for (const fragment of ['ihEndpoint.placeholder = preset.endpointPlaceholder;', 'ihBucket.placeholder = preset.bucketPlaceholder;', 'ihBase.placeholder = preset.publicBasePlaceholder;', 'ihHint.textContent = $t(preset.hintKey);', 'ihStyleSel.value = preset.defaultAddressStyle;', 'ihInsecureCb.checked = preset.allowInsecureDefault;']) {
      expect(dialogs).toContain(fragment);
    }
  });

  it('端点只能到主机：带路径段、查询串、锚点或非 http(s) 的写法都不接受；空值单独报告', () => {
    expect(endpointProblem('https://s3.us-east-1.amazonaws.com')).toBeNull();
    expect(endpointProblem('  https://minio.example.com:9000/  ')).toBeNull();
    expect(endpointProblem('http://192.168.1.10:9000')).toBeNull();
    expect(endpointProblem('')).toBe('empty');
    // 末尾单个斜杠只是「到主机」的另一种写法，不算路径段
    expect(endpointProblem('https://s3.example.com/')).toBeNull();
    for (const bad of ['https://s3.example.com/bucket', 'https://s3.example.com/a/b/', 'https://s3.example.com?x=1', 'https://s3.example.com#frag', 'ftp://s3.example.com', 's3.example.com', 'https://user:pw@s3.example.com']) {
      expect(endpointProblem(bad), bad).toBe('path');
    }
  });

  it('公网基址：非空且合法的 http(s) 地址才通过', () => {
    expect(publicBaseUrlProblem('https://cdn.example.com')).toBe(false);
    expect(publicBaseUrlProblem('http://192.168.1.10:9000/bucket')).toBe(false);
    for (const bad of ['', '  ', 'cdn.example.com', 'ftp://cdn.example.com', 'javascript:alert(1)', 'https://']) {
      expect(publicBaseUrlProblem(bad), bad).toBe(true);
    }
    // 面板保存前先拦：端点带路径、启用图床时公网基址不合法
    const dialogs = shellSource('app-dialogs');
    expect(dialogs).toContain("if (next.s3Endpoint && endpointProblem(next.s3Endpoint) === 'path') {");
    expect(dialogs).toContain("if (next.imageHostEnabled && publicBaseUrlProblem(next.publicBaseUrl ?? '')) {");
  });

  it('前导斜杠的前缀不拼出双斜杠；中文与空格键名按 RFC3986 编码', () => {
    const key = buildObjectKey({ s3Prefix: '/img/', s3NameTemplate: '{date}/{hash}' }, { date: '2026-10-17', hash: 'abcdef012345', mime: 'image/png' });
    expect(key).toBe('img/2026-10-17/abcdef012345.png');
    expect(key.startsWith('/')).toBe(false);
    expect(buildPublicUrl('https://cdn.example.local', key)).toBe('https://cdn.example.local/img/2026-10-17/abcdef012345.png');
    expect(buildPublicUrl('https://cdn.example.local', buildObjectKey({ s3Prefix: '\\\\shots\\\\', s3NameTemplate: '{name}' }, { date: 'd', hash: 'h', name: '截图 A.png', mime: 'image/png' })))
      .toBe('https://cdn.example.local/shots/%E6%88%AA%E5%9B%BE%20A.png');
    expect(encodePath('img/截图 A.png')).toBe('img/%E6%88%AA%E5%9B%BE%20A.png');
  });

  it('密钥按行粘贴带尾随换行时先清理再入库；面板不回显已保存的明文凭据', () => {
    const dialogs = shellSource('app-dialogs');
    expect(dialogs).toContain('const sk = ihSk.value.trim();');
    expect(dialogs).not.toContain('const sk = ihSk.value;');
  });

  it('Rust 侧离线黄金向量覆盖五家（真实载荷哈希、作用域、主机头、编码），签名不再使用未签名载荷', () => {
    const sigv4 = readText('src-tauri/src/commands/s3_sigv4.rs');
    for (const name of ['golden_aws_put_real_payload_sha256', 'golden_oss_put_virtual_host_scope', 'golden_cos_put_appid_bucket_host', 'golden_r2_put_path_style_auto_region', 'golden_minio_put_host_with_port_real_hash', 'golden_head_empty_payload_both_styles', 'golden_cjk_and_space_key_rfc3986_encoded']) {
      expect(sigv4, name).toContain(`fn ${name}()`);
    }
    expect(sigv4).toContain('mybucket.s3.oss-cn-hangzhou.aliyuncs.com');
    expect(sigv4).toContain('/cn-hangzhou/s3/aws4_request');
    expect(sigv4).toContain('img-1250000000.cos.ap-guangzhou.myqcloud.com');
    expect(sigv4).toContain('/mybucket/img/');
    expect(sigv4).toContain('/auto/s3/aws4_request');
    expect(sigv4).toContain('host:192.168.1.10:9000');
    expect(sigv4).toContain('img/2026-12-13/%E6%88%AA%E5%9B%BE%20A.png');
    const s3 = rustCommandSource('s3');
    expect(s3).not.toContain('"UNSIGNED-PAYLOAD"');
    expect(s3).toContain('let payload_hash = hex_lower(&sha256(&prepared.bytes));');
    expect(s3).toContain('fn credentials_are_trimmed_before_validation()');
    expect(s3).toContain('fn rotated_webp_transcodes_to_png_and_key_suffix_syncs()');
  });
});
