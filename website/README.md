# ZiEdit 官网

零构建、零依赖的中英双语静态站。`index.html` 已包含两种语言的全部内容；截图、样式和脚本均使用相对路径，因此同时适用于本地根路径预览与线上 `/ZiEdit/` 子路径。

## 本地预览

任选一种静态服务器，在本目录运行：

```bash
python -m http.server 8000
```

然后打开 <http://localhost:8000/>。

也可以使用：

```bash
npx serve .
```

`npx serve` 仅作为可选预览工具，不是项目依赖，也不会生成构建产物。

## 部署到 GitHub Pages

**自动部署**：main 分支上 `website/**` 的任何变更会由 [website-deploy 工作流](../.github/workflows/website-deploy.yml) 自动发布到 `gh-pages`；也可在 Actions 页面手动触发（workflow_dispatch）。

手动部署（应急）：

1. 将 `website/` **目录内的全部内容**（不含本 README.md）发布到 `gh-pages` 分支根目录（不要多套一层 `website/`）。
2. 在仓库的 **Settings → Pages** 中选择 **Deploy from a branch**，分支选择 `gh-pages`，目录选择 `/ (root)`。
3. 发布后访问 <https://sylx-c.github.io/ZiEdit/>。

站点无需 Jekyll、Node.js 构建或资源打包。更新时同步替换 HTML、CSS、JS 与图片即可。

## 双语言与截图

- 默认语言为简体中文；右上角切换只修改根元素的 `lang`，CSS 同步显示对应语言块。
- 用户选择保存在 `localStorage`；脚本在 `<head>` 中阻塞执行，在正文解析前恢复语言，不产生异步渲染窗口。
- 十二张截图（浅色、深色主题各六张）；首屏默认展示的 Markdown 浅色截图与 `fonts/JetBrainsMono-Regular.woff2`（SIL OFL 1.1）做预加载，其余随切换显示。所有 `<img>` 都有显式 `width="1280"` / `height="832"`，且不使用懒加载。
- 格式与主题切换由原生单选框与 CSS 完成；移动导航由原生复选框与 CSS 完成。

## 版本号与下载链接

- 全站下载链接统一指向 `https://github.com/sylx-c/ZiEdit/releases/latest`——永远解析到最新正式 Release，发版后无需改链接，也不会出现指向不存在标签的死链。
- 页内版本号（`.version` 元素）由 `site.js` 调用 GitHub Releases API 自动对齐最新标签，且仅在远端正式版本不低于静态兜底版本时更新，防止新官网上线或草稿发布期被旧版标签倒退覆盖。`index.html` 中的静态版本号与当前工程版本同步维护。
- 官网由 [website-deploy 工作流](../.github/workflows/website-deploy.yml) 在 main 的 `website/**` 变更时先运行 `verify-public-hygiene.mjs`、素材溯源与官网截图溯源（`capture-website-assets.mjs --verify`，离线核对截图散列）门禁，再自动部署到 `gh-pages`。若线上内容与 main 不一致，可在 Actions 页手动触发一次 website-deploy，或推送任意 `website/**` 变更。
