// @vitest-environment jsdom
// IPC 边界契约：zasset 受控资源地址的跨平台形态，以及 CSV 关标签释放命令的参数名。
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const call = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: call }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
import { clipboardReadImage, csvClose, defaultImageDir, legacyOutline, textJobCancel, textJobResult, textJobStart, textReadAll, textSave, textTargetVersion, zassetUrl } from './ipc';

type Runtime = { convertFileSrc?: (filePath: string, protocol?: string) => string };
const setRuntime = (value: Runtime | undefined) => {
  (window as unknown as { __TAURI_INTERNALS__?: Runtime }).__TAURI_INTERNALS__ = value;
};

/** Tauri 运行时注入的 convertFileSrc 形态：Windows / Android 映射为 http://<protocol>.localhost，
 *  其余桌面平台映射为 <protocol>://localhost。这里只还原这一分支，供断言我们的封装是否原样透传。 */
function tauriRuntime(osName: 'windows' | 'macos' | 'linux') {
  return vi.fn((filePath: string, protocol = 'asset'): string => {
    const encoded = encodeURIComponent(filePath);
    return osName === 'windows'
      ? `http://${protocol}.localhost/${encoded}`
      : `${protocol}://localhost/${encoded}`;
  });
}

const NATIVE_PATH = 'C:\\docs\\pic a.png';
const ENCODED_PATH = 'C%3A%5Cdocs%5Cpic%20a.png';

beforeEach(() => setRuntime(undefined));
afterEach(() => { setRuntime(undefined); call.mockReset(); });

it('改名后验证实体和内容再续存，拒绝同长度的替换文件', async () => {
  const old = { resolvedParent: 'folder', parentId: 'p', name: 'before', absent: false, len: 1, modifiedMs: 1,
    fileId: 'id', contentDigest: 'first', encoding: 'UTF-8', bom: '', lineEndings: 'none' };
  let current = { ...old, name: 'after', fileId: 'another' };
  call.mockImplementation(async command => command === 'text_target_version' ? current : undefined);
  const save = () => textSave('after', '2', 'UTF-8', 3, { len: 1, modifiedMs: 1, version: old, relocated: true });
  await expect(save()).rejects.toThrow('EXTERNAL_CHANGED');
  current = { ...old, name: 'after', contentDigest: 'other' };
  await expect(save()).rejects.toThrow('EXTERNAL_CHANGED');
  expect(call).not.toHaveBeenCalledWith('text_save', expect.anything());
  current = { ...old, name: 'after' };
  await save();
  expect(call).toHaveBeenCalledWith('text_save', expect.objectContaining({ path: 'after', expectedVersion: current }));
});

it('同一路径并发读取各自绑定原始版本，副本传递目标预检及来源，警告不丢失', async () => {
  const version = { resolvedParent: 'folder', parentId: 'p', name: 'a', absent: false, len: 1, modifiedMs: 1,
    fileId: 'id', contentDigest: 'first', encoding: 'UTF-8', bom: '', lineEndings: 'none' };
  const newer = { ...version, contentDigest: 'second' };
  call.mockResolvedValueOnce({ content: '1', version }).mockResolvedValueOnce({ content: '2', version: newer });
  const first = textReadAll('a');
  const second = textReadAll('a');
  expect(await second).toBe('2');
  expect(await first).toBe('1');
  expect(first.version).toEqual(version);
  expect(second.version).toEqual(newer);
  call.mockResolvedValueOnce(version);
  const expected = await textTargetVersion('a', 'UTF-8', 'b');
  expect(call).toHaveBeenCalledWith('text_target_version', { path: 'a', encodingName: 'UTF-8', sourcePath: 'b' });
  const receipt = { len: 1, modifiedMs: 1, warnings: ['BACKUP_FAILED'], version: newer };
  call.mockImplementation(async command => command === 'text_save' ? receipt : undefined);
  expect(await textSave('a', '2', 'UTF-8', 3, { len: 1, modifiedMs: 1, version: expected }, 'b')).toEqual(receipt);
  expect(call).toHaveBeenCalledWith('text_save', { path: 'a', content: '2', encodingName: 'UTF-8',
    backupKeep: 3, expectedLen: 1, expectedModifiedMs: 1, expectedVersion: version, sourcePath: 'b' });
});

it.each([
  ['windows', 'http://zasset.localhost'],
  ['macos', 'zasset://localhost'],
  ['linux', 'zasset://localhost'],
] as const)('%s：地址交给运行时按 zasset 协议生成，不再由前端写死 Windows 形态', (osName, origin) => {
  const convertFileSrc = tauriRuntime(osName);
  setRuntime({ convertFileSrc });
  expect(zassetUrl(NATIVE_PATH)).toBe(`${origin}/${ENCODED_PATH}`);
  expect(convertFileSrc).toHaveBeenCalledTimes(1);
  expect(convertFileSrc).toHaveBeenCalledWith(NATIVE_PATH, 'zasset');
});

it.each([
  ['无任何注入', undefined],
  ['注入对象缺 convertFileSrc', {}],
  ['convertFileSrc 不是函数', { convertFileSrc: 'broken' as unknown as Runtime['convertFileSrc'] }],
])('未注入 Tauri 运行时（%s）：回退 Windows 形态且路径整体编码一次', (_label, runtime) => {
  setRuntime(runtime);
  expect(zassetUrl(NATIVE_PATH)).toBe(`http://zasset.localhost/${ENCODED_PATH}`);
  expect(zassetUrl('/tmp/中/a?.pdf')).toBe('http://zasset.localhost/%2Ftmp%2F%E4%B8%AD%2Fa%3F.pdf');
});

it('csvClose 以 csv_close(path) 释放后端记录偏移表，并透传后端结果', async () => {
  call.mockResolvedValue(undefined);
  await expect(csvClose('D:\\data\\a.csv')).resolves.toBeUndefined();
  expect(call).toHaveBeenCalledTimes(1);
  expect(call).toHaveBeenCalledWith('csv_close', { path: 'D:\\data\\a.csv' });
  call.mockRejectedValueOnce('controlled failure');
  await expect(csvClose('D:\\data\\a.csv')).rejects.toBe('controlled failure');
});

it('textJobStart / textJobCancel / textJobResult 传递完整契约与进度/部分完成/取消/报错', async () => {
  call.mockResolvedValueOnce({ jobId: 'job-1' });
  const started = await textJobStart({
    kind: 'split',
    sourcePath: 'D:\\logs\\big.log',
    outputDir: 'D:\\logs\\out',
    mode: 'bytes',
    limit: 1024,
    allowOversizedSingleLine: false,
    overwrite: false,
  });
  expect(started).toEqual({ jobId: 'job-1' });
  expect(call).toHaveBeenLastCalledWith('text_job_start', {
    spec: expect.objectContaining({ kind: 'split', mode: 'bytes', limit: 1024 }),
  });

  call.mockResolvedValueOnce({
    jobId: 'job-1', kind: 'split', state: 'partial', phase: 'done',
    bytesRead: '2048', totalBytes: '4096', linesProcessed: 100, itemsDone: 1, itemsTotal: 2,
    outputs: [{ index: 1, path: 'D:\\logs\\out\\big.part0001.log', fileName: 'big.part0001.log',
      startByte: '0', endByte: '2048', lines: 100, bytes: '2048', sha256: 'abc', status: 'completed' }],
    error: 'DISK_FULL', skipped: [],
  });
  const partial = await textJobResult('job-1', false);
  expect(partial.state).toBe('partial');
  expect(partial.bytesRead).toBe('2048');
  expect(partial.outputs).toHaveLength(1);
  expect(partial.error).toBe('DISK_FULL');
  expect(call).toHaveBeenLastCalledWith('text_job_result', { jobId: 'job-1', release: false });

  call.mockResolvedValueOnce(true);
  expect(await textJobCancel('job-1')).toBe(true);
  expect(call).toHaveBeenLastCalledWith('text_job_cancel', { jobId: 'job-1' });

  call.mockRejectedValueOnce('MERGE_DUPLICATE_PART:a.log');
  await expect(textJobStart({
    kind: 'merge',
    parts: [{ path: 'a.log' }, { path: 'a.log' }],
    outputPath: 'out.log',
    overwrite: false,
  })).rejects.toBe('MERGE_DUPLICATE_PART:a.log');
});

it('收口媒体与大纲 IPC 封装（clipboardReadImage / defaultImageDir / legacyOutline）', async () => {
  call.mockResolvedValueOnce({ mime: 'image/png', dataBase64: 'AA==', width: 1, height: 1 });
  expect(await clipboardReadImage()).toEqual({ mime: 'image/png', dataBase64: 'AA==', width: 1, height: 1 });
  expect(call).toHaveBeenLastCalledWith('clipboard_read_image');

  call.mockResolvedValueOnce('D:\\imgs');
  expect(await defaultImageDir()).toBe('D:\\imgs');
  expect(call).toHaveBeenLastCalledWith('default_image_dir');

  call.mockResolvedValueOnce({ headings: [], source: 'none', truncated: false });
  expect(await legacyOutline('D:\\a.doc')).toEqual({ headings: [], source: 'none', truncated: false });
  expect(call).toHaveBeenLastCalledWith('legacy_outline', { path: 'D:\\a.doc' });
});
