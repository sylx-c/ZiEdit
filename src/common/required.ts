/** 索引或捕获组按前置条件必然存在时在此取值；万一缺失，在取值位置立即报告而不是把 undefined 带进后续逻辑。 */
export function required<T>(value: T, label = '必需的值'): NonNullable<T> {
  if (value == null) throw new Error(`${label}不存在`);
  return value;
}
