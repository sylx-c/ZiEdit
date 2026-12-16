/** 文件树在首屏可交互后挂载。失败时让下次重建重新加载。 */
export function loadTree() {
  return import('./tree');
}
