# ZiEdit 使用指南

本文按常见任务介绍 ZiEdit 的操作路径。菜单名称以当前界面语言为准。全局快捷键使用下文标出的 Ctrl；部分编辑器键位采用 Mod（macOS 为 Command，其他平台为 Ctrl），请以应用内快捷键参考为准。

## 1. 打开文件与文件夹

- 未打开任何文件时，主区域保持纯空白背景；可从「文件 → 打开文件…」、工具栏左侧的打开文件图标或 `Ctrl+O` 开始。
- 按 `Ctrl+O` 选择一个或多个文件，按 `Ctrl+Shift+O` 选择文件夹。
- 也可以在文件树中筛选、双击文件，或把文件拖到窗口。重复打开同一路径会激活已有标签。
- 按 `Ctrl+N` 新建未命名文本。首次保存时选择文件路径；按 `F5` 从磁盘重新加载。
- 文件树右键可新建、重命名、删除到回收站；在路径框粘贴绝对路径并按 Enter 可直接打开。
- 左侧一次显示两个页签（默认「文件 / 大纲」，点 ⇄ 换到「最近 / 收藏」，再点换回），点击即切换。打开本地文件时，文件树只高亮当前文件；目录默认收起，不会自动展开所在目录。
- 文件树自动监听当前目录与已展开的子目录：在资源管理器里新建、重命名或删除文件后约 1 秒内自动同步，并保留展开状态与当前文件高亮。目录为空、全部被隐藏、过滤无结果或无法访问时，树区显示原因与恢复按钮（显示全部文件、清除过滤、重试）。
- 窗口重新获得焦点或切回标签时检查外部修改：干净缓冲自动重载并提示；有未保存修改时保留当前编辑，并在编辑区顶部显示冲突条，可选择“保留当前编辑”“重新加载磁盘版”或“对比差异”（用当前内存内容与磁盘最新内容比较）。文件被移走或删除后，可用“另存为”保留缓冲内容。

## 2. 文本编辑与只读视图

- 不超过 10 MiB 的普通文本直接进入编辑面；更大的文本使用分块流式只读面，并在视图顶部显示常驻辅助条，点击「提取 / 拆分此文件…」可直达图形化大文件任务，支持按行范围提取、按行数或字节数拆分以及合并分片（完成后可直接点击结果在应用内新标签打开或定位目录，原文件不受影响）。
- `Ctrl+Z` 撤销，`Ctrl+Y` 或 `Ctrl+Shift+Z` 重做，`Insert` 切换插入/改写，`Alt+Z` 切换自动换行（按标签记住，重启并恢复会话后保留）。
- 可编辑的 JSON/XML（含未命名草稿）按 `Ctrl+Shift+J` 格式化。磁盘只读文件仍可在内存缓冲中编辑；写回失败时使用“另存为”。
- 工具栏中段的「编辑 | 只读」切换当前文本标签的形态：点「编辑」进入可编辑形态，点「只读」进入只读形态（按标签的会话只读锁）；Markdown 标签在此处显示「源码 | 预览 | 即时」三态开关（见第 6 节）。编辑菜单中的「全局只读锁定（所有标签）」作用于所有标签。
- 注释切换：Markdown 文档的 `Ctrl+/` 用于源码与即时渲染互切（见第 6 节），但在即时渲染的嵌入式代码块内按 `Ctrl+/` 直接切换代码行注释而不切出当前视图；需要切换 Markdown 正文注释时，用「编辑 → 切换注释」、源码面右键「切换注释」或命令面板。其它语言的 `Ctrl+/` 仍切换注释。
- 视图菜单的「缩略图」控制右侧缩略图；开启时右侧显示自绘滚动条与全文缩略图（按行号与缩进抽象绘制），可点击或拖动定位、用滚轮翻页。关闭缩略图只收起地图，竖向滚动条保留；设置中的「短文档自动收起缩略图」可按文档长度自动隐藏。
- 视图菜单的「列标尺」与「列标线」为可选开关，仅在等宽文本视图（源码编辑面与大文件流式查看面）生效：列标尺在正文上方显示列号刻度，列标线默认在 80、120 列画竖向参考线。
- 点击状态栏的编码格可切换常用编码（与「编码转换另存」同一张清单），文档按新编码重新读取；有未保存修改时先确认。

## 3. 保存、备份与崩溃恢复

- `Ctrl+S` 保存当前内容；`Ctrl+Shift+S` 另存为。按标签的只读锁只保护原文件：锁住时不能写回，但仍可另存到新路径。CSV / TSV 在表格形态下同样可以另存为。「编码转换另存」「换行转换另存」与 Unicode 规范化另存统一在命令面板提供入口（`Ctrl+Shift+P` 后搜索「另存」），把转换结果写入新文件。
- 默认自动保存目标是旁路恢复快照，原文件不会因定时快照被改写。设置中可改为直接写原文件，或把自动保存间隔设为 `0` 关闭定时保存和快照。
- “关闭时自动保存”单独控制关闭流程。关闭标签或恢复会话遇到未保存修改时，按提示选择保存、放弃或取消。
- 异常退出后启动时会显示可恢复的缓冲。选择要恢复的项目后检查内容，再用 `Ctrl+S` 保存；也可全部丢弃。快照可能缺少最后几次输入。
- 本地历史快照：在设置中启用「保存前自动备份旧版本」后，通过菜单「工具 → 本地历史快照…」（或命令面板）可查看当前文档的历史快照列表（每条含时间与大小），以只读方式预览任一快照，一键把它与当前内容拉起双文件对比，或经确认安全恢复到该版本；快照来自普通文件备份目录，不引入任何私有数据库或专有文档格式。
- 在设置中启用备份并设置保留份数；工具菜单可打开备份目录。恢复快照和备份属于不同机制。

## 4. 矩形选区与列编辑
- 在源码编辑面按 `Alt+C`（普通文本与代码文档也可点工具栏中段的「列」），再拖拽选取矩形；列模式的开关状态会被记住，重启后沿用；即使未开启列模式，也可直接 `Alt+拖拽`。
- `Alt+Shift+↑/↓/←/→` 扩展矩形，列模式中 `Shift+方向键` 调整边界，`Esc` 清除矩形回到单光标。竖直拖动（跨行而横向几乎不动）得到零宽的列光标；`Alt+单击` 增删一个列光标。
- 列模式下连续输入会在每一行的同一位置同步写入（含中文输入法上屏），`Tab` 整列插入缩进；行尾之外以虚拟空格高亮，零宽列光标下 `Backspace` / `Delete` 向左 / 向右逐字删除。中文、全角字符与制表符都按视觉列对齐。
- `Ctrl+C` 复制矩形，短行会补空格；`Delete` 或 `Backspace` 删除所选列并将右侧文本左移。
- 右键「列操作」分四组：填充与编号（列填充、列编号…、补齐固定列宽、插入空列）、内容变换（大小写、列内数字增减、排序、去重）、对齐与求和、剪切 / 粘贴 / 删除列；「列编号…」可设置起始值、步长、最少位数、进制（10 / 16 / 8 / 2）、前缀与后缀并实时预览。右键菜单不会清除已经选好的矩形。
- 即时渲染和大文件流式查看面不提供列编辑；请切回源码编辑面。

## 5. 查找、替换与跳转

- `Ctrl+F` 查找，`Ctrl+H` 替换，`F3`/`Shift+F3` 跳到下一处/上一处，`Ctrl+G` 按从 1 开始的行号跳转。
- 查找栏支持区分大小写、全字和正则。替换只对可编辑文本提供；流式查看面只有查找。
- `Ctrl+Shift+F` 在文件中查找，选择目录并设置文件通配符；点击结果可跳到对应行。
- 多文件查找默认遵守所选目录内各级 `.gitignore` 规则，跳过被忽略的文件与目录（查找面板的「遵守 .gitignore」开关可关闭）；命中的文件与结果按路径稳定排序。
- 跨文件批量替换支持先预览后执行、写前持久化批次清单与独立操作保护副本；支持按批次安全回退（遇外部并发改动时按冲突守卫拦截提示，绝不静默覆盖）。
- 渲染预览与即时渲染都在原位查找并高亮；`Ctrl+H` 在即时渲染下带着当前查找词切到源码并展开替换，渲染预览是只读的、不提供替换。执行批量操作前先确认范围并保留备份。

## 6. Markdown 三种形态

- 三种形态：预览（严格只读的渲染预览）、即时（所见即所得的即时渲染）与源码。Markdown 标签的工具栏中段是「源码 | 预览 | 即时」三态开关，状态栏模式格与视图菜单「Markdown」提供同样的切换，`Ctrl+/` 可在源码与即时渲染之间互切（限 4 MiB 以内文档，且未开启全局只读）；右键菜单不提供形态切换。不可用的形态在开关中置灰，悬停可查看原因。渲染预览与即时渲染共用同一渲染内核，互切不重新解析文档；即时渲染与源码互切时先建好新视图再一次性呈现，切换前后保持阅读位置、大纲高亮延续，不闪白。
- 源码和即时渲染允许编辑；预览严格只读并显示琥珀色只读锁，但仍可选择复制、复制代码块、点击链接、查看大纲和查找。
- Markdown 文件默认以预览打开，新建的 Markdown 文件与切到 Markdown 的空白草稿直接进入即时渲染；默认打开形态与阅读宽度可在设置修改。源码可编辑至 10 MiB；预览和即时渲染限 4 MiB，超过上限时继续使用源码。
- 输入 `# `、`- `、`1. `、`- [ ] `、`> `、`> [!NOTE] `、三反引号围栏、`---`、`$$`、`[TOC]` 等会自然成稿，`**粗体**`、`_斜体_`、`[文字](地址)`、`![替代](图片)` 等输入规则同样生效；支持标题大纲、GFM 表格、MathJax 数学公式、Mermaid 图表和代码块的语法高亮（预览与点入编辑同一套配色，全部六套皮肤下均满足 WCAG AA 对比度）。即时渲染的右键「段落 ▸」提供标题 1–6、普通段落、列表、引用、提示块、代码块、公式块、插入表格与目录，「格式 ▸」提供加粗、斜体、下划线、行内代码、删除线、高亮、上下标、超链接（`Ctrl+K` 链接对话框）与清除格式；表格内右键可对齐、增删与移动行列、复制表格为 Markdown，代码块可改语言、一键复制，公式块与 Mermaid 图表在源码下方实时预览；任务列表复选框单击切换，`[TOC]` 生成可点击目录，Front Matter 可就地编辑，脚注引用与回链可互跳。
- 工具栏中段的「链接」「表格」按钮分别打开链接与插入表格对话框：链接可填链接文字与地址，表格可指定行数与列数。
- 写作辅助：视图菜单「Markdown」中的专注模式淡化当前块之外的内容，打字机模式让光标保持在视野固定高度（跨重启保留）。状态栏显示字数，点击可查看中文字数、英文词数、字符数、块数与预计阅读时间。粘贴的 Markdown 文本自动转为结构化内容（`Ctrl+Shift+V` 粘贴为纯文本）；选区可复制为 Markdown、纯文本或 HTML。
- 链接：渲染预览中单击外链交系统浏览器、相对 `.md` 链接在新标签打开、`#锚点` 页内跳转；即时渲染中单击链接弹出操作卡（打开链接 / 编辑地址 / 复制地址 / 取消），`Ctrl/Cmd+单击` 直接打开。可编辑的即时渲染中右键链接提供「编辑链接…」「复制链接地址」「取消链接」，链接可打开时另有「打开链接」。
- 图片可拖入或粘贴到即时渲染并写入本地，可设置替代文本与 25%–100% 缩放；外部远程图片默认阻止：本次运行中首次以渲染面打开含外部远程图片的文档时弹出三态选择——「继续阻止」保持离线、「仅本次打开」仅在当前标签生效且关闭即清、「始终允许」开启并保存设置中的「加载 Markdown 远程图片」；自有图床图片经本地缓存照常显示。启用图床后，上传和取图会访问你配置的 S3 兼容地址（默认仅允许公网目标，自建局域网服务可在设置中按需开启「允许连接本机或局域网自建服务」，云元数据地址始终拦截）；访问凭据保存在操作系统用户级加密保险库中（Windows DPAPI、macOS 钥匙串、Linux 优先 DH 加密 Secret Service 会话；无可用钥匙串时只保留在本次会话内存并提示），界面不回显明文密钥，更改端点后旧凭据自动解绑。配置弹窗提供五家服务商预设模板（AWS S3、阿里云 OSS、腾讯云 COS、Cloudflare R2、MinIO / 自建 S3）、对应的最小权限策略示例与「测试连接」，默认在上传前剥离照片的位置与设备隐私元数据（可关闭）。
- 当 macOS 或 Linux 系统钥匙串处于锁定状态时，已保存的图床凭据只是暂时读不出：设置与图床弹窗会提示先解锁钥匙串，不会误报成「尚未配置凭据」，也不会静默改存到内存。
- 即时渲染的代码块：复制按钮在右上角，语言输入与自动补全在右下角（靠近窗口底边时候选列表向上展开）；点击进入代码块编辑时字号、行距与位置保持不变。在空行键入 ```` ``` ```` 或 ```` ```py ```` 这类围栏开头时，光标旁会弹出语言候选：方向键挑选，`Enter` / `Tab` 或点击即生成对应语言的代码块，`Esc` 收起。代码块内支持 `Ctrl/Cmd+/` 切换代码行注释（不触发外部视图切换），按 `Ctrl+S` 保存当前文档。
- 离线导出与导出前审查：文件菜单提供「导出审查并导出…」「导出为独立 HTML (.html)…」「导出为 Word (.docx)…」与「导出为 PDF (.pdf)…」，按当前最新正文（含未保存修改与草稿）生成离线成品。导出前审查可一次性定位缺图、越界附件、公式/图表错误、标题跳级与失效锚点，远程图片默认严格空选；取消导出立即释放会话内存且不留半成品。
- Markdown 多段局部保真与写前复核：在即时渲染下同时修改首尾或多处段落时，块级 LCS 对齐自动复用全部未改动中间段落原字节、空行、引用式链接、脚注与原有末尾换行；中英文标点邻接强调按标准 Markdown 写回且不给普通标点加多余反斜杠；直存、切回源码、草稿首存与恢复快照均经过独立重解析语义复核，检测到意外漂移时保留原件与编辑并阻断覆盖。
- 提示块兼容更多常见类型：支持自定义标题（`> [!NOTE] 标题`）与 `+` / `-` 折叠标记的保真渲染与写回。
- 跨软件纯文本互通：无歧义时 `==高亮==` 语法原样写回，分隔线默认写回 `---`，表格单元格内换行写回 `<br>`，与主流 Markdown 笔记、编辑器交换文件不丢样式。
- 英文界面下导出时，提示块标题与脚注标题用英文。

## 7. CSV、图片、PDF 与 Office

- CSV/TSV 以表格视图打开，可在工具栏切换分隔符；可选取单元格与矩形区域、查看当前单元格完整文本、在表内搜索，并通过快捷键或菜单复制单元格 / 区域 TSV / 整行。不超过 10 MiB 的 CSV/TSV 可双击、`Enter` 或 `F2` 就地编辑单元格，支持对称撤销/重做（`Ctrl+Z` / `Ctrl+Y` / `Ctrl+Shift+Z`）、单元格粘贴（`Ctrl+V` 或右键）、取消勾选「首行作为表头」时直接编辑首行，以及独立配置筛选列与排序列并在筛选/排序激活状态下原地改值（保持滚动位置不清空，重开弹窗完整回显条件）；`Ctrl+S` 保存（保持原编码与行尾）。更大的文件与 Excel 工作簿保持只读，超过 256 MiB 时表格不可用，使用源码流式视图。
- 图片视图支持缩放、旋转、适应窗口和 100% 显示，并可复制原图文件。
- PDF 提供连续整页渲染、位置对齐的可选文字层（可划词复制正文）、全文搜索（`Ctrl+F`，上一个 / 下一个跨页定位）、书签大纲、页码跳转、缩放和旋转；超过 100 MiB 不加载。加载失败或加密文件请用系统查看器。
- Word 提供版式预览、纸张外观、正文查找与标题大纲；含修订时可打开修订明细。工作簿用底部标签切换工作表，表头冻结，坐标框显示当前位置，公式按钮只切换显示、不重算。演示文稿按幻灯片卡片阅读，也可切到文本投影；正文查找（`Ctrl+F`）会显示命中计数。Word 预览可打开不超过 100 MiB 的文件，演示文稿最多 512 页，超出时给出提示。这些视图不回写原文件。
- Word 纸张设为「跟随主题」时，深色主题下文档里显式设置的纯黑文字与纯白底色自动换成可读的深浅，彩色文字与图片保持原样；切回「原样白纸」即恢复文档原貌。修订明细展开在正文区域内的右侧抽屉里，不遮挡顶栏与底部页码条。
- 工作簿与演示文稿只能阅读：不提供另存入口（「另存为」对这两种类型不可用）；工作簿没有源码形态，工具栏只提供公式显示开关。
- Word 按独立纸张分页展示，底部页码条显示「当前页 / 总页数」，可输入页码或用上一页 / 下一页跳转，滚动时页码实时联动。右侧「缩略图」开启时，PDF、Word 与演示文稿在右侧显示选页小地图：点击任意页即跳转，滚动时高亮跟随。每页的页码标在缩略图下方，Word 与演示文稿还在页码下标出章节标题。

## 8. 双文件对比

- 点工具栏左段的「比较文件」图标，或打开工具菜单“比较文件…”，选择两个文件；也可在文件树按住 `Ctrl` 选择两个文件后右键比较。Word 文档与工作簿也能作为对比的一侧，按各自的文本投影比较。
- 并排 / 统一、折行、仅看差异、交换两侧、全部展开与全部折叠统一在顶部工具栏的对比段；视图内只保留规范化另存与编码转换另存。「并排 / 统一」分段以按下态显示当前布局，「仅看差异」与已打开的差异清单按钮同样显示按下态。
- 对比视图提供并排与统一视图，可交换两侧、自动折行，关闭折行后可横向滚动查看长行。使用差异导航或 `Alt+←/→` 跳到上一处/下一处差异；`Ctrl+F` 可在两侧全文查找。单击行号、双击文本或右键可跳到对应行，单击文本只用于选字。可只显示差异并按图例过滤类别。冻结快照对比不能交换两侧。
- 除增加、删除和修改外，还会标出编码、同形字符、Unicode 规范化、不可见字符、行尾空白和 BOM 差异。
- 局部差异取回：冲突对比与历史快照对比支持在当前会话连续多次勾选差异应用到内存缓冲（含即时渲染存活内核并支持 `Ctrl+Z` 一步撤销）；普通双文件对比支持选择应用到左侧或右侧可编辑文本/Markdown（未打开的目标自动建脏标签写入内存，绝不直接覆写磁盘；CSV/TSV 与 Office 文档保持只读不可合并）。
- 规范化操作先预览再另存为新文件。任一源文件变化后重新比较，避免使用过期结果；二进制输入不能比较。规范化另存与编码转换另存只处理不超过 100 MiB 的文件；对比本身不受这个上限约束，更大的文件仍可打开并比较。
- 工作簿对比可开启「双表对照」：两侧工作表并排、纵向联动滚动，差异行与差异单元格高亮。再开启「差异清单」时，清单停靠在右侧与双表对照并排、互不遮挡；点击清单条目可直接定位并高亮目标单元格。
- 并排视图关闭自动折行时，底部出现左右两条独立的横向滚动条：拖动任一条，两侧同步水平滚动，每一栏按自己的内容宽度限位，长行不会把另一栏挤出视野。
- Word 修订记录可直接读成差异清单：打开「按修订对比」后修订报告停靠在右侧，可从报告头部关闭，再次点击工具栏按钮也会收起。

## 9. 标签页与侧栏

- `Ctrl+Tab` 按最近使用切换标签；`Ctrl+PageUp/PageDown` 按标签顺序切换。`Ctrl+W` 关闭当前标签，`Ctrl+Shift+W` 关闭全部，`Ctrl+Shift+T` 重开最近关闭的标签。
- 侧栏大纲可跳到标题或代码符号；「最近」与「收藏」面板可重开路径，收藏支持分组。

## 10. 设置、外观与字体

- `Ctrl+,` 打开设置。面板按「常规与外观 / 编辑与排版 / Markdown 与图床 / 文件与备份 / 日志与诊断」五个分组组织，顶部页签切换分组，搜索框可按「字体」「图床」「缩略图」「备份」「日志」等关键词跨组查找。
- 窗口采用统一的单行合并标题栏：单行 32px，主菜单靠左，顶栏其余部分只作拖拽区、不显示文字（品牌名也不显示），当前文件名由标签栏承载、不在顶栏重复，打开文档与未打开文档时顶栏一致；工具栏紧随头部之下。系统任务栏与 Alt+Tab 的窗口标题为 `ZiEdit — 文档名`（有未保存修改时前置 `● `），无文档时为 `ZiEdit`；同名标签显示所在目录（如 `config.json (a)`）；窗口按钮贴齐右上角，最大化按钮在最大化 / 还原图标与提示之间切换。
- 「视图 → 外观」提供六套浅深皮肤：浅色的简洁白、冷锋蓝、复古白与深色的石墨、曜石黑、松烟。六套皮肤统一覆盖编辑器、Markdown、代码高亮与差异对比，重设计的冷锋蓝（北欧冰川蓝灰画布 + 利落钴蓝强调）、复古白（象牙宣纸画布 + 深炭墨正文 + 赤陶朱砂强调）与石墨（中性中深铅灰画布 + 沉稳下沉外壳 + 雾钴蓝强调）配色层次更分明；文字与交互对比度全部满足 WCAG AA。
- 工具栏中段的「文字」控件（文本与 Markdown 视图可见）、`Ctrl+=`/`Ctrl+-` 调整字号（10–18），`Ctrl+0` 在全部视图（含 Markdown 即时渲染）统一恢复字号为 12（即时渲染内转为普通段落使用 `Ctrl+Shift+0`）；源码与流式文本视图中也可用 `Ctrl+滚轮`。视图菜单“外观”也提供主题、文字大小与字体。
- 从“视图 → 外观 → 导入本地字体…”选择编辑字体，或恢复默认 JetBrains Mono。
- 设置面板内所有偏好修改（含语言、字体、主题与图床开关）均采用草稿事务管理：仅点击「保存」才持久化，存在未保存修改时点取消或按 `Esc` 会提示确认并完整回滚；清空快照、清空备份与清空日志归入独立维护操作区并需二次确认。
- 「帮助 → 关于」内提供「查看最新版本」按钮，仅通过系统默认浏览器打开官方 GitHub Releases 页面，应用自身不发起后台联网检查。
- 「最小化到托盘」依赖系统托盘。在没有托盘的环境（部分 Linux 桌面）里该项不可选并附有说明，关闭按钮一律按「直接退出」处理。
- 文件与备份分组：新建文档默认保存位置可选当前文件所在目录、固定保存目录或交给系统；固定保存目录行提供「选择」与「清除」，未设置固定目录时「没有打开文件夹时，也把上面的固定目录显示在左侧文件树里」自动置灰并说明前置条件。
- 自动保存方式分为「临时恢复快照（推荐：不改写原文件，异常退出后可恢复）」与「直接写入原文件（每 N 秒保存一次）」，N 随上方间隔实时变化；选项下方的说明卡解释它与「保存前自动备份旧版本」的区别。快照目录显示真实路径、份数与占用，可恢复默认、打开目录或经确认一键清空快照。
- 「保存前自动备份旧版本」可设置保留份数；备份目录同样显示路径与占用，可选择、恢复默认、打开目录或经确认一键清空备份。备份目录尚未创建时点击「打开备份目录」会弹出说明对话框，可直达设置备份目录或立即创建并打开。
- 日志与诊断分组显示本地运行日志的路径与占用，可选择目录、恢复默认、打开日志目录或经确认清空日志（修改目录保存后即时生效，无需重启）；关于对话框只提供打开日志目录，清空日志入口在设置页。日志只保留当前一份，单文件上限 512 KB。

## 11. 快捷键与命令面板

- 帮助菜单“快捷键参考”按分类列出当前注册的快捷键；在搜索框中输入按键、操作名称或分类即可筛选。当前文件、视图和焦点会影响动作是否可用。
- 顶部工具栏分三段：左侧为固定的新建、打开、保存、另存为、比较文件、撤销/重做、剪切/复制/粘贴、查找/替换/跳行按钮；中段随当前文件类型变化（Markdown 为「源码 | 预览 | 即时」三态开关与格式按钮，图片、PDF 为缩放、旋转、查找等，Office 为阅读形态切换、缩放与查找等）；右端只有命令面板与主题切换。不适用的按钮置灰，悬停可查看原因。
- `Ctrl+Shift+P` 打开命令面板，可搜索并执行更多动作，也可搜索文件。对话框、命令面板和菜单打开时会拦截全局快捷键。
- `Alt+F/E/S/V/T/H` 分别打开文件、编辑、搜索、视图、工具和帮助菜单；方向键导航，Enter 执行，Esc 关闭。`F11` 最大化或还原窗口。
- 编辑器快捷键应先聚焦正文；平台使用 macOS `Command` 或其他平台 `Ctrl` 的 Mod 键。以快捷键参考中显示的实际按键为准。

---

# ZiEdit User Guide

This guide follows the same eleven topics as the in-app Help panel. Menu names follow the selected interface language. Global shortcuts use the Ctrl keys shown below; some editor shortcuts use Mod (Command on macOS, Ctrl elsewhere). Follow the in-app shortcut reference.

## 1. Open files and folders

- With no file open, the main area stays a plain blank background; start from File → Open File…, the Open File icon on the left of the toolbar, or `Ctrl+O`.
- Press `Ctrl+O` to choose one or more files, or `Ctrl+Shift+O` to choose a folder.
- You can also filter the file tree, double-click a file, or drop files into the window. Opening a path that already has a tab activates that tab. `Ctrl+N` creates an untitled text document.
- Use `F5` to reload from disk. Context-menu actions in the tree create, rename or move items to the trash. Paste an absolute path into the path field and press Enter.
- Two sidebar tabs are visible at a time (Files / Outline by default; press ⇄ to flip to Recent / Favorites and back); click to switch. Opening a local file highlights the file in the tree; folders stay collapsed by default and the file's folder is not expanded automatically.
- The tree watches the current folder and the expanded subfolders: files created, renamed or deleted in the system file manager appear within about a second, keeping the expansion state and the active file highlight. An empty folder, one with everything hidden, a filter with no matches or an inaccessible folder shows the reason and a recovery button (show all files, clear filter, retry).
- When the window regains focus or you switch back to a tab, external changes are checked: a clean buffer reloads automatically with a notice; unsaved edits are kept and a conflict bar appears above the editor with **Keep my edits**, **Reload from disk** and **Compare** (current in-memory text against the latest disk content). If a file was moved or deleted, use Save As to keep the buffer.

## 2. Text editing and read-only views

- Ordinary text up to 10 MiB opens in the editor. Larger text uses a chunked streaming read-only view with a persistent top bar offering **Extract / Split this file…** to extract line ranges, split by lines or bytes, or merge parts using graphical file browsers (completed outputs can be clicked to open directly in a tab, leaving the source untouched).
- `Ctrl+Z` undoes, `Ctrl+Y` or `Ctrl+Shift+Z` redoes, `Insert` toggles insert/overwrite, and `Alt+Z` toggles wrapping (remembered per tab and kept after restarting into the restored session). Format editable JSON/XML (including untitled drafts) with `Ctrl+Shift+J`.
- The Edit | Read-only segment in the toolbar switches the current text tab's form: Edit enters the editable form and Read-only applies a per-tab session lock. Markdown tabs show a Source | Preview | Instant switch here instead (see section 6). Global read-only lock (all tabs) in the Edit menu applies to every tab. A disk read-only file can still be changed in memory; use Save As if writing back fails. A per-tab read-only lock only protects the original file: while locked it cannot be written back, but Save As to a new path still works.
- Toggle Comment: in Markdown documents `Ctrl+/` switches between source and Instant Rendering (see section 6), while inside an embedded code block in Instant Rendering `Ctrl/Cmd+/` toggles line comments without switching views; to comment Markdown prose, use Edit → Toggle Comment, the source context menu, or the command palette. In other languages `Ctrl+/` still toggles comments.
- View → Minimap controls the right-hand minimap; when on, a custom scrollbar and a whole-document minimap (abstracted by line number and indent) appear, with click, drag and wheel navigation. Turning the minimap off hides only the map and keeps the vertical scrollbar; Auto-hide minimap for short documents in Settings hides it by document length.
- View → Column Ruler and View → Column Guides are optional switches for monospaced text views (the editable source view and the large-file streaming view): Column Ruler shows column numbers above the text, and Column Guides draws vertical guide lines at columns 80 and 120.
- Click the encoding cell in the status bar to switch between the common encodings (the same list as Convert Encoding & Save As); the document is read again with the new encoding, confirming first when there are unsaved edits.

## 3. Save, backups and crash recovery

- `Ctrl+S` saves the current content; an untitled document asks for a path. `Ctrl+Shift+S` saves a copy. CSV / TSV files can also be saved as a copy from the table view. Convert Encoding & Save As, Convert Line Endings & Save As and Unicode-normalization Save As live in the command palette (`Ctrl+Shift+P`, then search for Save As) and write the converted result into a new file.
- Autosave defaults to sidecar recovery snapshots, so timed snapshots do not rewrite the original file. Settings can switch to direct file writes, or set the interval to `0` to disable timed saves and snapshots.
- Auto-save on close is separate. When closing tabs or restoring a session with unsaved edits, choose Save, Discard or Cancel in the confirmation.
- After an abnormal exit, startup lists recoverable buffers. Restore selected items and review them before pressing `Ctrl+S`, or discard all. A snapshot may miss the last few keystrokes.
- Local history snapshots: with Back up previous versions before saving enabled in Settings, you can open the history list for the current document (each entry shows its time and size), preview any snapshot read-only, launch a two-file comparison of it against the current content with one click, or restore that version safely after confirmation. Snapshots live in the ordinary backup folder — no private database or proprietary format.
- Enable backups in Settings and set how many copies to keep; Tools opens the backup folder. Restore snapshots and backups are separate mechanisms.

## 4. Rectangle selection and column editing

- In the source editor, press `Alt+C` (or click Column in the middle of the toolbar for plain-text and code documents), then drag a rectangle. The column-mode switch is remembered across restarts. `Alt+drag` also works when the switch is off.
- `Alt+Shift+Up/Down/Left/Right` grows the rectangle. In column mode, `Shift+Arrow` adjusts its edges. Press Esc to return to a single cursor. A vertical drag (across lines with little horizontal movement) creates a zero-width column caret; `Alt+click` adds or removes a column caret.
- In column mode, typing writes to the same position on every line (including IME input) and `Tab` inserts indentation in the whole column; the space beyond line ends is highlighted as virtual space, and with a zero-width caret `Backspace` / `Delete` removes one character to the left / right on every line. CJK characters, full-width characters and tabs all align by visual column.
- `Ctrl+C` copies the rectangle and pads short lines with spaces. Delete or Backspace removes the selected columns and shifts remaining text left.
- Column editing is available in the source editor only; Instant Rendering and the large-file streaming view do not provide it. Switch back to the source editor to edit columns.
- Right-click Column has four groups: fill and numbering (column fill, Number columns…, pad to fixed width, insert blank column), content changes (case, increment/decrement numbers, sort, de-duplicate), alignment and sums, and cut / paste / delete column. Number columns… sets the start value, step, minimum digits, radix (10 / 16 / 8 / 2), prefix and suffix with a live preview. The context menu keeps the existing rectangle.

## 5. Find, replace and go to line

- `Ctrl+F` opens Find, `Ctrl+H` opens Replace, `F3`/`Shift+F3` moves to the next/previous match, and `Ctrl+G` jumps to a one-based line number.
- Find supports case sensitivity, whole words and regular expressions. Replace is available only for editable text; the streaming view provides find only.
- `Ctrl+Shift+F` searches files in a selected directory with filename globs. Click a result to open its line.
- Search in files follows the `.gitignore` rules at every level of the chosen folder and skips ignored files and directories; turn this off with the Respect .gitignore switch in the search panel. Matching files and hits are sorted by path.
- Cross-file batch replace previews changes before writing, persists a batch manifest with isolated protection copies before the first file write, and supports safe batch revert with external-conflict protection.
- Rendered preview and Instant Rendering both find in place with highlights. `Ctrl+H` in Instant Rendering switches to source with the current search term and opens Replace; the read-only rendered preview offers no replacement. Confirm the scope before running a batch operation and keep a backup when making broad replacements.

## 6. Three Markdown modes

- Three forms: Preview (a strictly read-only rendered view), Instant (the what-you-see-is-what-you-get Instant Rendering editor) and Source. Markdown tabs show a Source | Preview | Instant switch in the middle of the toolbar; the status-bar mode cell and View → Markdown offer the same switches, and `Ctrl+/` toggles between source and Instant Rendering (documents up to 4 MiB, while global read-only is off). Context menus contain no mode items. Unavailable forms are greyed out in the switch with a hover explanation. Rendered preview and Instant Rendering share one rendering kernel, so switching between them does not reparse the document; switching between Instant Rendering and source builds the new view first and reveals it at once, keeping your reading position and outline highlight without a white flash.
- Source and Instant Rendering allow edits. Preview is strictly read-only with an amber lock, but still supports text selection and copying, code-block copy, links, the outline and find.
- Markdown files open in Preview by default; new Markdown files and blank drafts switched to Markdown open directly in Instant Rendering. Change the default open mode and reading width in Settings. Source mode edits files up to 10 MiB; Preview and Instant Rendering are limited to 4 MiB. Above those limits use source.
- Typing `# `, `- `, `1. `, `- [ ] `, `> `, `> [!NOTE] `, triple-backtick fences, `---`, `$$`, `[TOC]` and similar markers creates structure naturally, and `**bold**`, `_italic_`, `[text](url)` or `![alt](image)` input rules apply as well. Heading outlines, GFM tables, MathJax, Mermaid and code-block syntax highlighting are supported (the same colors in preview and when editing inside the block, meeting WCAG AA contrast in all six themes). In Instant Rendering, the Paragraph context submenu offers headings 1–6, a plain paragraph, lists, quotes, callouts, code blocks, math blocks, insert table and a table of contents; Format offers bold, italic, underline, inline code, strikethrough, highlight, sub/superscript, links (the `Ctrl+K` link dialog) and clear formatting. Inside a table, the context menu aligns, inserts, deletes and moves rows and columns and copies the table as Markdown; code blocks have editable languages and one-click copy; math blocks and Mermaid diagrams preview live below their source; task checkboxes toggle on click, `[TOC]` builds a clickable outline, Front Matter is edited in place, and footnote references and back-links jump both ways.
- The Link and Table buttons in the middle of the toolbar open dialogs: the link dialog takes link text and an address, and the table dialog takes a row count and a column count.
- Writing aids: Focus mode (View → Markdown) dims everything except the current block, and Typewriter mode keeps the caret at a fixed height in the viewport (both persist across restarts). The status bar shows the word count; click it for Chinese characters, English words, characters, blocks and estimated reading time. Pasted Markdown text is converted into structured content (`Ctrl+Shift+V` pastes plain text), and a selection can be copied as Markdown, plain text or HTML.
- Links: in rendered preview, clicking opens external links in the system browser, relative `.md` links in a new tab and `#anchors` in place. In Instant Rendering, clicking a link shows an action card (Open link / Edit address / Copy address / Cancel), and `Ctrl/Cmd+click` opens it directly. In editable Instant Rendering, right-clicking a link offers Edit link…, Copy link address and Remove link, plus Open link when the link can be opened.
- Drop or paste images into Instant Rendering to store them locally, then edit alt text and choose 25%–100% scaling. External remote images are blocked by default: the first time in a run that a document containing external remote images opens in a rendered view, a three-choice prompt appears — **Keep blocked** stays offline, **This session only** allows images only in the current tab until closed without saving, and **Always allow** turns on and saves "Load remote Markdown images" in Settings. Your own image-host pictures still display from the local cache. When image hosting is enabled, uploads and retrieval access the configured S3-compatible endpoint (public endpoints only by default; enable "Allow localhost or LAN self-hosted services" in Settings for self-hosted LAN servers, while cloud-metadata addresses always stay blocked); access credentials live in an OS user-level encrypted vault (Windows DPAPI, macOS Keychain, Linux Secret Service preferring DH-encrypted sessions; without an available keychain they stay in session memory only, with a notice), the UI never echoes the secret key, and changing the endpoint unbinds the old credentials. The configuration dialog offers five provider presets (AWS S3, Alibaba Cloud OSS, Tencent Cloud COS, Cloudflare R2, MinIO / self-hosted S3) with matching least-privilege policy examples and Test Connection; location and device privacy metadata is stripped from photos before upload by default (can be turned off).
- On macOS and Linux, while the system keychain/keyring is locked the saved image-host credentials are only temporarily unreadable: Settings and the image host dialog ask you to unlock it instead of reporting that no credentials are configured, and nothing is silently downgraded to memory.
- Code blocks in Instant Rendering keep the copy button at the top right and the language field with autocomplete at the bottom right (the suggestion list opens upwards near the bottom of the window); clicking into a code block keeps its font size, line spacing and position unchanged. Inside a code block, `Ctrl/Cmd+/` toggles line comments without switching views, and `Ctrl+S` saves the document.
- Offline export and pre-export review: File → Export Review…, Export as Standalone HTML (.html)…, Export as Word (.docx)… and Export as PDF (.pdf)… build clean offline deliverables from the latest content (including unsaved edits and drafts). Pre-export review locates missing assets, outside-folder files, math/diagram errors, skipped headings and broken anchors, keeping remote images unchecked by default; cancelling immediately releases session memory and leaves no partial file.
- Multi-span Markdown preservation and write review: block-level LCS matching preserves untouched middle paragraphs, blank lines, reference links, footnotes and trailing newlines byte-for-byte even when edits span the start and end of a document; punctuation-adjacent emphasis writes back as clean Markdown without unnecessary backslashes; direct save, switching to source, first draft save and recovery snapshots all pass through independent reparse verification.
- Callouts support more common types: custom titles (`> [!NOTE] Title`) and `+` / `-` fold markers render and write back faithfully.
- Plain-text interop: unambiguous `==highlight==` marks round-trip, dividers default to `---`, and line breaks inside table cells round-trip as `<br>`, so files swap cleanly with mainstream Markdown note apps and editors.
- When exporting to Word, JPEG photos without rotation metadata are embedded as-is instead of being converted to PNG. Local, embedded and own image-host cached images share a 256 MiB total budget; images beyond it become placeholder notices. In the English UI the callout titles and the footnote heading are written in English.

## 7. CSV, images, PDF and Office

- CSV/TSV opens as a table with selectable delimiters. Select cells or rectangular ranges, inspect the complete current-cell text, search within the table, and copy a cell, a TSV range or a whole row through shortcuts or menus. CSV/TSV files up to 10 MiB support in-place cell editing by double-click, `Enter` or `F2`, with symmetric undo/redo (`Ctrl+Z` / `Ctrl+Y` / `Ctrl+Shift+Z`), cell paste (`Ctrl+V` or context menu), editing the first row when "First row as header" is unchecked, and independent filter/sort columns with in-place editing that preserves scroll position and echoes active criteria on reopen; `Ctrl+S` saves (keeping the original encoding and line endings). Larger files and Excel workbooks remain read-only; above 256 MiB, use the streaming source view.
- Images support zoom, rotation, fit-to-window and 100% display, and can copy the original image file.
- PDF provides continuous full-page rendering, a position-aligned selectable text layer for copying body text, full-text search (`Ctrl+F`, with previous/next cross-page navigation), bookmark outlines, page jumps, zoom and rotation. Files above 100 MiB are blocked. Use the system viewer for failures or encrypted files.
- Word provides layout preview, paper appearance, find and heading outlines; documents with revisions can open a revision list. Workbooks switch sheets from bottom tabs, freeze headers, show the current cell in a name box, and use a formula button that only changes the display. Presentations open as slide cards, can switch to a text projection, and support find (`Ctrl+F`) with a hit count. Word preview opens files up to 100 MiB and presentations up to 512 slides; larger input is reported. These views do not write back.
- With Word paper set to Follow theme, explicitly black text and pure white backgrounds in the document switch to readable dark and light tones under dark themes, while colored text and pictures keep their original look; Original white restores the document as written. The revision list opens in a drawer inside the page area and does not cover the header or the page bar.
- Workbooks and presentations are read-only: Save As is unavailable for these two types. Workbooks have no source view; the toolbar only offers the formula display switch.
- Word is shown as separate pages with a page bar at the bottom showing current page / total pages; type a page number or use previous / next to jump, and the number follows while you scroll. With the right-side Minimap switched on, PDF, Word and presentations show a page minimap on the right: click any page to jump, and the highlight follows scrolling. Each page's number is shown below its thumbnail; Word and presentations also list section titles under the numbers.

## 8. Compare two files

- Click the Compare Files icon on the left of the toolbar, or choose Tools → Compare Files and select two files; you can also Ctrl-click two files in the tree and compare from the context menu. Word documents and workbooks can also be one side of the comparison, compared through their text projections.
- Comparison offers side-by-side and unified views, can swap the sides, wraps long lines, and scrolls horizontally when wrapping is off. Use difference navigation or `Alt+Left/Right` for the previous/next difference, and `Ctrl+F` to search both sides. Click a line number, double-click text, or use the context menu to jump; a single click on text only selects it. Filter categories with the legend. A frozen snapshot comparison cannot swap sides.
- Side-by-side / unified, wrap, only-differences, swap, expand all and collapse all live in the compare segment of the top toolbar; the view itself keeps only Normalize & Save As and Convert Encoding & Save As. The Side-by-side / Unified segment shows the selected layout as pressed, and the Only Differences and opened difference-list buttons do the same.
- Comparison identifies added, removed and changed content as well as encoding, confusable characters, Unicode normalization, invisible characters, trailing spaces and BOM differences.
- Selective diff apply: conflict and history comparisons support consecutive multi-step apply into memory buffers (synced to live Instant Rendering with one-step `Ctrl+Z` undo); regular two-file comparisons allow choosing the left or right editable text/Markdown side (unopened targets open as dirty in-memory tabs without writing disk; CSV/TSV and Office remain read-only).
- Preview normalization repairs before saving to a new file. Compare again after either source changes; binary input is unsupported. Normalization save and encoding-conversion save handle files up to 100 MiB; comparison itself is not capped at that limit, and larger files still open and compare.
- Workbook comparison offers Dual tables: both sheets scroll together vertically with changed rows and cells highlighted. With the Diff list also on, the list docks on the right next to the sheets without overlap; click an entry to locate and highlight its cell.
- In the side-by-side view with wrapping off, two independent horizontal scroll bars appear at the bottom. Drag either one to scroll both sides together horizontally; each side is limited by its own content width, so a long line never pushes the other side out of view.
- Word revision marks can be read straight into a difference list: turn on By revisions and the revision report docks on the right. Close it from its header, or click the toolbar button again.

## 9. Tabs and the sidebar

- `Ctrl+Tab` switches by recent use; `Ctrl+PageUp/PageDown` follows tab order. `Ctrl+W` closes the current tab, `Ctrl+Shift+W` closes all, and `Ctrl+Shift+T` reopens the last closed tab.
- The outline navigates headings and code symbols; Recent and Favorites reopen paths; favorites can be grouped.

## 10. Settings, appearance and fonts

- Press `Ctrl+,` to open Settings. The panel is organised into General & Appearance, Editor & Layout, Markdown & Image Host, Files & Backup, and Logs & Diagnostics; tabs switch groups and the search box finds options across groups by keywords such as font, image host, minimap, backup and log.
- The window uses a single merged title bar: one 32 px row with the main menu on the left and no text at all in the remaining space (the brand name is not shown either); the active file name stays in the tab bar and is not repeated in the title bar, whether a document is open or not. The toolbar sits directly below the header. The taskbar and Alt+Tab window title reads `ZiEdit — document name` (with a leading `● ` when modified) and `ZiEdit` with no document; tabs with the same name show their parent directory (for example `config.json (a)`); the window controls are flush with the top-right corner, and the maximize button switches between maximize and restore icons and tooltips.
- View → Appearance offers six light and dark themes: Paper, Frost Blue and Vintage Paper in the light family, Graphite, Onyx and Pine Smoke in the dark family. All six uniformly cover the editor, Markdown, syntax highlighting and diff views. The redesigned Frost Blue (Nordic glacier blue-gray canvas with a crisp cobalt accent), Vintage Paper (ivory rice-paper canvas with dark charcoal text and terracotta accents) and Graphite (neutral mid-dark lead-gray canvas with a settled chrome and a misty cobalt accent) have clearer color layering, and every theme meets WCAG AA text and interaction contrast.
- Use the Text control in the middle of the toolbar (visible for text and Markdown views), `Ctrl+=`/`Ctrl+-` for sizes 10–18; `Ctrl+0` resets font size to 12 across all views including Instant Rendering (converting a block to a plain paragraph in Instant Rendering uses `Ctrl+Shift+0`). `Ctrl+wheel` also works in source and streaming text views. View → Appearance also contains theme, text size and font controls.
- Import a font through View → Appearance → Import local font, or restore JetBrains Mono.
- Settings edits (including language, font, theme and image-host switches) use a draft transaction: nothing persists until you click Save, and clicking Cancel or pressing `Esc` with unsaved edits prompts and rolls back; destructive clear actions (snapshots, backups and logs) live in a separate Maintenance section with confirmation.
- **Help → About → Check for Updates** opens the official GitHub Releases page in your system browser with zero background update requests.
- Minimize to tray requires a system tray. Where no tray is available (some Linux desktops) the option is disabled with an explanation, and the close button always exits directly.
- Files & Backup: the default location for new documents can be the current file folder, a fixed save folder or the system; the fixed folder row offers Choose and Clear, and when no fixed folder is set, “When no folder is open, show the fixed folder above in the left file tree” is disabled with a prerequisite note.
- The autosave target offers Temporary recovery snapshots (recommended: the original file is not rewritten and recovery is possible after an abnormal exit) and Write directly to the original file (save every N seconds); N follows the interval field live, and the note card below explains how this differs from Back up previous versions before saving. The snapshot folder shows its real path, file count and size, and can be reset, opened or cleared after confirmation.
- Back up previous versions before saving sets how many backups to keep; the backup folder also shows its path and size and can be chosen, reset, opened or cleared after confirmation. If the backup folder does not exist, Open Backup Folder shows an explanatory dialog with direct links to Settings or to create and open it immediately.
- Logs & Diagnostics shows the local run log path and size, and can choose a folder, reset to default, open the folder or clear the log after confirmation (folder changes take effect immediately on save); the About dialog only opens the log folder, and the clear-log entry lives on the Settings page. Only one log file is kept, capped at 512 KB.

## 11. Shortcuts and command palette

- Help → Keyboard Shortcuts lists registered keys by category. Search by a key combination, action or category. Availability depends on the current file, view and focus.
- The toolbar has three segments: the left holds fixed New, Open, Save, Save As, Compare Files, Undo/Redo, Cut/Copy/Paste and Find/Replace/Go to Line buttons; the middle follows the active file type (the Source | Preview | Instant switch and formatting buttons for Markdown; zoom, rotate and find for images and PDF; reading-mode switch, zoom and find for Office); the right holds only the command palette and theme switch. Unavailable buttons are disabled with a hover explanation.
- `Ctrl+Shift+P` opens the command palette for more actions and file search. Dialogs, the palette and menus intercept global shortcuts.
- `Alt+F/E/S/V/T/H` opens File, Edit, Search, View, Tools and Help. Use arrows to navigate, Enter to run and Esc to close. `F11` maximizes or restores the window.
- Focus the document for editor shortcuts. Use Command on macOS and Ctrl elsewhere for Mod shortcuts; follow the keys shown in the in-app reference.
