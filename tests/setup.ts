import { afterAll } from 'vitest';
import { clearIrFrames } from '../src/common/render-queue';
import { settleBackground } from '../src/common/background';

// 每个测试文件收尾清空渲染队列：jsdom 环境拆除后，残留的 rAF/定时器回调
// 会以「requestAnimationFrame is not defined」形式在下一个文件的窗口炸出。
afterAll(() => clearIrFrames());
// 视图挂起后发起的后台动态 import（语言包、缩略图着色器）可能晚于用例结束才落地：慢机器上环境已拆除，
// 加载器会把它作为 EnvironmentTeardownError 抛出并让整个文件判失败。收尾前等在途加载落定。
afterAll(async () => { await settleBackground(); });
