// 后台加载登记：视图挂起后发起的动态 import（语言包、缩略图着色器）在测试环境里可能晚于用例结束才落地，
// 环境已拆除时 Vite 会把它作为 EnvironmentTeardownError 抛出、让整个测试文件判失败（慢机器上才复现）。
// 产品逻辑不变：发起方照旧不等待；测试收尾前统一等在途加载落定即可。
const pending = new Set<Promise<unknown>>();

/** 登记一个后台加载；返回原 promise，拒绝由调用方自行处理。 */
export function background<T>(load: Promise<T>): Promise<T> {
  const tracked = load.then(
    () => undefined,
    () => undefined,
  ).then(() => { pending.delete(tracked); });
  pending.add(tracked);
  return load;
}

/** 等在途的后台加载落定（有上限：加载卡死时不拖死收尾，由用例自身的超时去暴露）。 */
export async function settleBackground(timeoutMs = 10_000): Promise<void> {
  const wait = Promise.all([...pending]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([wait, new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
  clearTimeout(timer);
}
