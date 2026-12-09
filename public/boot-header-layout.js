// 首帧绘制之前按本地缓存落窗口头部布局（经典布局用户冷启动不再先闪一帧紧凑）。
// 同源外联、放在样式表之前阻塞执行（页面 CSP 只放行同源脚本，不用内联）；缓存键与壳层的 HEADER_LAYOUT_CACHE 一致，
// 真正的设置随后由壳层按 settings.json 应用（见 src/shell/chrome.ts 的 applyHeaderLayout）。
(function () {
  try {
    if (localStorage.getItem('ZiEdit-header-layout') === 'classic') {
      document.documentElement.setAttribute('data-header-layout', 'classic');
      // 经典布局的菜单行不是标题栏：静态骨架按出厂的紧凑布局给菜单栏写了拖拽属性，首帧前要摘掉。
      // 本脚本在 <head> 里执行、正文尚未解析，所以文档解析完成后再处理。
      var stripMenubarDrag = function () {
        var menubar = document.getElementById('menubar');
        if (menubar) menubar.removeAttribute('data-tauri-drag-region');
      };
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', stripMenubarDrag, { once: true });
      } else {
        stripMenubarDrag();
      }
    }
  } catch (_) {
    /* 存储不可用或被禁用：保持出厂的紧凑布局 */
  }
})();
