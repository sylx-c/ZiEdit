import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  INSTALLER_LICENSE_SEPARATOR, REQUIRED_MARKERS, SOURCE_URL, eulaText, installerLicenseText, missingMarkers,
} from "./collect-webview2-runtime-notice.mjs";

// 官方 evergreenHtml 的形状样本：折行排版的 <p>/<h3>、<b> 强调、<hr> 分隔、&nbsp; 对齐、含 <li> 的列表与带 href 的 <a>
const SAMPLE = [
  '<div class="webview__terms-container">\n\t<div>\n\t\t<div class="webview__terms">',
  '\t\t\t<p>MICROSOFT SOFTWARE LICENSE TERMS</p>',
  '\t\t\t<p>MICROSOFT EDGE WEBVIEW2 RUNTIME</p>',
  '\t\t\t<div>\n\t\t\t\t<hr />\n\t\t\t</div>',
  '\t\t\t<p>\n\t\t\t\tThese license terms are an agreement between you and Microsoft Corporation (or one of its\n\t\t\t\taffiliates). R&amp;D &quot;quoted&quot; &lt;tag&gt; it&#39;s &#65; and &#x42;.</p>',
  '\t\t\t<h3><b>1.&nbsp;&nbsp;&nbsp; </b><b>DISTRIBUTABLE CODE.</b></h3>',
  '\t\t\t<p>\n\t\t\t\t<b>a)&nbsp;&nbsp; </b>You may copy and distribute the object code of the software; and\n\t\t\t</p>',
  '\t\t\t<ul>\n\t\t\t\t<li>tout ce qui est relié au logiciel; et</li>\n\t\t\t\t<li>les réclamations au titre de violation de contrat.</li>\n\t\t\t</ul>',
  '\t\t\t<p>See the open-source list at <a href="https://thirdpartysource.microsoft.com">thirdpartysource.microsoft.com</a>. Required SmartScreen notice applies.</p>',
  '\t\t</div>\n\t</div>\n</div>',
].join("\n");

test("eulaText：块级标签换行、源码折行压成单行、<li> 转「- 」、去标签、解实体（命名 / 十进制 / 十六进制），不改动措辞", () => {
  const text = eulaText(SAMPLE);
  const lines = text.split("\n");
  assert.equal(text.endsWith("\n"), true, "以单个换行收尾");
  assert.equal(lines[0], "MICROSOFT SOFTWARE LICENSE TERMS");
  assert.equal(lines[1], "", "块之间恰好一个空行");
  assert.equal(lines[2], "MICROSOFT EDGE WEBVIEW2 RUNTIME");
  assert.deepEqual(lines.filter(line => line.startsWith("- ")), [
    "- tout ce qui est relié au logiciel; et",
    "- les réclamations au titre de violation de contrat.",
  ]);
  assert.ok(lines.includes('These license terms are an agreement between you and Microsoft Corporation (or one of its affiliates). R&D "quoted" <tag> it\'s A and B.'), text);
  assert.ok(lines.includes("1. DISTRIBUTABLE CODE."), "标题里的 &nbsp; 对齐折成单个空格：\n" + text);
  assert.ok(lines.includes("a) You may copy and distribute the object code of the software; and"), text);
  assert.ok(lines.includes("See the open-source list at thirdpartysource.microsoft.com. Required SmartScreen notice applies."), "链接标签去除、锚文本保留");
  assert.equal(/<|>/.test(text.replace(/<tag>/, "")), false, "除锚文本里实体解码出的字面量外不再有标签");
  assert.equal(/&[a-zA-Z#0-9]+;/.test(text), false, "不残留实体");
});

test("eulaText：未在解码表里的实体按未处理失败（不静默丢字）；空输入同样失败", () => {
  assert.throws(() => eulaText("<p>Copyright &copy; Microsoft</p>"), /Undecoded entity &copy;/);
  assert.throws(() => eulaText("<p>&#xZZ;</p>"), /numeric entity/);
  assert.throws(() => eulaText(""), /missing or empty/);
});

test("installerLicenseText：项目 LICENSE 在前、分隔说明在中、微软完整条款在后；关键标记齐全", () => {
  const terms = eulaText(SAMPLE);
  const text = installerLicenseText("MIT License\n\nCopyright (c) 2026 ZiEdit\n", terms);
  assert.ok(text.startsWith("MIT License\n\nCopyright (c) 2026 ZiEdit\n\n"));
  assert.ok(text.includes(INSTALLER_LICENSE_SEPARATOR));
  assert.ok(text.trimEnd().endsWith("Required SmartScreen notice applies."));
  assert.deepEqual(missingMarkers(terms), [], "样本含全部关键标记");
  assert.deepEqual(missingMarkers("MICROSOFT EDGE WEBVIEW2 RUNTIME\nnothing else"), REQUIRED_MARKERS.slice(1));
});

test("导入模块不联网、不写文件：直跑守卫下只有显式调用才访问网络与磁盘", async () => {
  const self = fileURLToPath(new URL("./collect-webview2-runtime-notice.mjs", import.meta.url));
  const before = fs.statSync(self).mtimeMs;
  let fetched = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { fetched++; throw new Error("network must not be touched on import"); };
  try {
    const mod = await import(pathToFileURL(self).href);
    assert.equal(typeof mod.eulaText, "function");
    assert.equal(typeof mod.collectMaterials, "function");
    assert.equal(mod.SOURCE_URL, SOURCE_URL);
  } finally { globalThis.fetch = originalFetch; }
  assert.equal(fetched, 0);
  assert.equal(fs.statSync(self).mtimeMs, before);
});
