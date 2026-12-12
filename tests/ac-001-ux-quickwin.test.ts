// UX 快赢批（用户 2026-10-17 工单，001 v2.5 / 007 v0.14）源码契约锁：
//   行高亮默认加深（六主题取值）｜--md-fs 废止（Markdown 正文脱离字号设置）｜
//   IR 工具栏形态段移除｜会话恢复草稿序号续排｜opener open-path 权限移除。
// 规格依据：001 规则 17/19/25/30/31 v2.5；007 规则 2/3/20 v0.14。
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { shellSource, shellSources } from './shell-sources';

const read = (p: string): string => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
// 壳层拆分后各归其位：工具栏/菜单装配在 app.ts，动作定义在 action-registry（肯定断言指明模块）。
const app = shellSource('app');
const actions = shellSource('action-registry');
// 010：工具栏中段的清单收口到 view-capabilities（视图侧的活动描述与壳层回落共用同一份）
const viewCaps = read('../src/shell/view-capabilities.ts');
const css = read('../src/styles.css');
const caps = read('../src-tauri/capabilities/default.json');
// i18n 按语种拆包后：zh 文案在 i18n/zh-CN.ts，en 文案在 i18n/en-US.ts
const i18nZh = read('../src/common/i18n/zh-CN.ts');
const i18nEn = read('../src/common/i18n/en-US.ts');

describe('001 v2.17：只读入口与使用模式（只读本标签化）', () => {
  it('工具栏放本标签「编辑|只读」段，全局只读走工具菜单且保留选中态', () => {
    expect(viewCaps).toContain("seg: ['view.tabEdit', 'view.tabLock']");
    expect(actions).toContain("id: 'view.tabEdit'");
    expect(actions).toContain("id: 'view.tabLock'");
    expect(actions).toContain("id: 'view.readOnly'");
    expect(app).toContain("{ action: 'view.readOnly' }");
    // 010：执行落在活动实例的结构入口上（不再按具体视图类 instanceof），判决来源是活动描述的编辑提供者
    expect(actions).toContain("callMethod('setReadOnly', locked)");
    for (const src of shellSources()) expect(src).not.toContain("'view.hex'");
    expect(i18nZh).toContain("'tb.tabEdit': '编辑'");
    expect(i18nZh).toContain("'tb.readOnly': '只读'");
    expect(i18nEn).toContain("'tb.readOnly': 'Read-only'");
  });
  it('目录拖放先确认，状态栏右键复用视图动作，提示保留4秒', () => {
    expect(app).toContain("st.isDir && !await dlgConfirm($tf('msg.confirmDropFolder', p))");
    expect(app).toContain("statusbar.addEventListener('contextmenu'");
    expect(app).toContain("['view.invisible', 'view.toggleRuler', 'view.minimap']");
    expect(read('../src/shell/dialogs.ts')).toContain('}, 4000)');
  });
});

describe('001 规则 17 v2.5：当前行高亮默认加深', () => {
  it('styles.css 六主题 --line-hl 精确取值（paper 降 L；其余主题使用各自 accent 低透明铺色）', () => {
    expect(css).toMatch(/--line-hl:oklch\(0\.97 0\.001 106\.424\)/); // paper
    expect(css).toMatch(/--line-hl:oklch\(0\.52 0\.15 258 \/ 0\.12\)/); // warm
    expect(css).toMatch(/--line-hl:oklch\(0\.781 0\.064 252\.31 \/ 0\.12\)/); // graphite
    expect(css).toMatch(/--line-hl:oklch\(0\.791 0\.033 196\.496 \/ 0\.12\)/); // black
    expect(css).toMatch(/--line-hl:oklch\(0\.939 0\.005 258\.325\)/); // classic：浅灰底上用实色压深，与 paper 同一手法
    expect(css).toMatch(/--line-hl:oklch\(0\.756 0\.11 78\.178 \/ 0\.11\)/); // pine：柔金，与既有暗色分开
    expect(css).not.toMatch(/--line-hl:oklch\(0\.958/); // 修前 paper 过浅值不得残留
  });

  it('取色器初始色对齐 paper 新默认', () => {
    const settings = read('../src/shell/settings.ts');
    expect(settings).toContain("'#f5f5f4'");
    expect(settings).not.toContain("'#eaeef4'");
  });
});

describe('010：Markdown 中段「编辑|只读」两态；形态分段为 源码|预览|即时 三态（2026-12-02 所有者定序）', () => {
  it('形态分段只有一组且顺序为 源码 | 预览 | 即时；两态段与状态栏模式格读同一组动作；格式组常驻', () => {
    for (const src of shellSources()) expect(src).not.toContain("seg: ['view.mdSource', 'view.mdPreview', 'view.mdWysiwyg']");
    expect(viewCaps.match(/\{ seg: \['tbmd\.[^\]]*\] \}/g)).toEqual(["{ seg: ['tbmd.source', 'tbmd.preview', 'tbmd.ir'] }"]);
    expect(viewCaps).toContain("seg: ['view.tabEdit', 'view.tabLock']");
    expect(viewCaps).toMatch(/tbmd\.headings/);
  });

  it('「文字大小 ▸」子菜单 i18n 双语', () => {
    expect(i18nZh).toContain("'menu.zoomGroup': '文字大小'");
    expect(i18nEn).toContain("'menu.zoomGroup': 'Text Size'");
  });
});

describe('会话恢复后草稿序号续排', () => {
  it('bumpDraftSeqFromStore 定义 + 启动恢复挂点（命名会话恢复已随命名会话移除）', () => {
    expect(app).toMatch(/function bumpDraftSeqFromStore\(\): void/);
    expect(app).toContain('const m = /^draft:\\/\\/(\\d+)$/.exec(t.path);'); // 按 draft://N 取历史最大
    expect(app.match(/bumpDraftSeqFromStore\(\); \/\/ .*会话恢复后草稿序号/g)?.length).toBe(1);
  });
});

describe('001 规则 30 v2.5：外链交系统浏览器', () => {
  it('opener 只剩 openUrl（外链系统浏览器）；open-path 权限移除', () => {
    expect(app).toMatch(/import \{ openUrl \} from '@tauri-apps\/plugin-opener'/);
    expect(app).not.toMatch(/openPath as openBundled/);
    expect(caps).not.toContain('opener:allow-open-path');
    expect(caps).toContain('opener:default'); // openUrl 外链仍需默认权限
  });
});

describe('007 规则 20 v2.1（2026-10 用户定稿）：--md-fs 令牌保持废止，统一 PM 面正文随 --md-fs-pm 派生', () => {
  it('旧字号令牌不复活；--md-fs-pm 由编辑区字号派生（缺省 15px），渲染预览与即时渲染共用同一令牌', () => {
    expect(app).not.toContain("'--md-fs'");
    // 恒定正文令牌不恢复旧字号设置令牌（007 规则 16/20）。
    expect(css).not.toContain('var(--md-fs)');
    expect(app).toContain('--md-fs-pm'); // applyFontSize/boot 注入派生字号
    expect(app).not.toContain('--md-fs-user'); // 旧 IR / 静态预览的派生令牌已随管线退役
    const pmCss = read('../src/markdown-view/pm/styles.css');
    expect(pmCss).toMatch(/\.md-prose\{[^}]*font-size:var\(--md-fs-pm,15px\)/);
  });
});

describe('007 规则 3 v0.14（v0.16 引擎重造收编）：代码块观感两管线分立', () => {
  it('不再携带旧编辑器样式；排版尺寸通过实际渲染面验收', () => {
    expect(css).not.toContain('.md-wysiwyg');
    expect(css).not.toContain('md-legacy-ir');
  });
});
