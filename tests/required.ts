/** 夹具必须提供的对象或回调缺失时，在取值位置立即报告。 */
export function required<T>(value: T, label = '测试所需的值'): NonNullable<T> {
  if (value == null) throw new Error(label + '不存在');
  return value;
}
