/** 标签拖拽落点：TabStore.move 的 to 是删除源标签后的最终索引。 */
export function tabDropIndex(source: number, target: number, before: boolean, count: number): number {
  if (source < 0 || target < 0 || source >= count || target >= count || source === target) return -1;
  const removedTarget = target - (source < target ? 1 : 0);
  const index = removedTarget + (before ? 0 : 1);
  return Math.max(0, Math.min(count - 1, index));
}
