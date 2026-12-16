// 保持 ES2020 兼容，字典可没有原型，也可能包含同名属性。
const own = Object.prototype.hasOwnProperty;

export function hasOwnKey(target: object, key: PropertyKey): boolean {
  return own.call(target, key);
}
