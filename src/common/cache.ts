// Map 保留插入顺序。调用者负责把命中的条目移动到末端。
export function evictOldest<K, V>(cache: Map<K, V>): void {
  const first = cache.keys().next();
  if (!first.done) cache.delete(first.value);
}
