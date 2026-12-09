// @vitest-environment jsdom
// IPC 边界契约：zasset 受控资源地址的跨平台形态，以及 CSV 关标签释放命令的参数名。
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const call = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: call }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
import { csvClose, zassetUrl } from './ipc';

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
afterEach(() => setRuntime(undefined));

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
