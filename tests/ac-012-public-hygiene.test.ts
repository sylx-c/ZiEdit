import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { archiveMembers, audit } from '../scripts/verify-public-hygiene.mjs';

/** 按字节构造 tar.gz：不依赖平台自带的 tar（Windows 的 bsdtar 与 Linux 的 GNU tar 输出格式不同） */
function tarGz(entries: ReadonlyArray<{ name: string; data?: string; directory?: boolean; long?: 'gnu' | 'pax' | 'prefix' }>): Buffer {
  const header = (name: string, size: number, type = '0', prefix = '') => {
    const h = Buffer.alloc(512);
    h.write(name.slice(0, 100), 0, 100, 'utf8');
    h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
    h.write(`${size.toString(8).padStart(11, '0')}\0`, 124); h.write('00000000000\0', 136);
    h.write('        ', 148);
    h.write(type, 156); h.write('ustar', 257); h.write('00', 263); h.write(prefix.slice(0, 155), 345, 155, 'utf8');
    h.write(`${h.reduce((total, byte) => total + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
    return h;
  };
  const padded = (data: Buffer) => [data, Buffer.alloc((512 - data.length % 512) % 512)];
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? '', 'utf8'), type = entry.directory ? '5' : '0';
    if (entry.long === 'gnu') {
      const name = Buffer.from(`${entry.name}\0`, 'utf8');
      blocks.push(header('././@LongLink', name.length, 'L'), ...padded(name));
    } else if (entry.long === 'pax') {
      // 记录总长 = 位数 + 空格 + 「path=」+ 名字 + 换行；位数随总长变化，算到稳定为止
      let digits = 1, length = 0;
      do { length = digits + 1 + 'path='.length + entry.name.length + 1; digits = String(length).length; } while (length !== digits + 1 + 'path='.length + entry.name.length + 1);
      const record = Buffer.from(`${length} path=${entry.name}\n`, 'utf8');
      blocks.push(header('PaxHeaders/x', record.length, 'x'), ...padded(record));
    }
    const split = entry.long === 'prefix' ? entry.name.lastIndexOf('/') : -1;
    blocks.push(header(split > 0 ? entry.name.slice(split + 1) : entry.name, data.length, type, split > 0 ? entry.name.slice(0, split) : ''), ...padded(data));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}
const root = fileURLToPath(new URL('..', import.meta.url));
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');
const tracked = execFileSync('git', ['-c', 'core.quotepath=false', 'ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(file => file && fs.existsSync(path.join(root, file)));

// 夹具里的违规字面量用拼接写出：本文件自身也是受检的公开文件
const INTERNAL_PATH_LINE = `const p = 'docs/${'tmp'}/report.json';\n`;
const MACHINE_PATH_LINE = `const home = 'C:${'\\Users\\'}Administrator\\app';\nexport const y = 1;\n`;
const SECRET_LINE = `export const key = "${'AKIA'}ABCDEFGHIJKLMNOP";\n`;

const tmpDirs: string[] = [];
afterAll(() => { for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true }); });

function fixture(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ziedit-hygiene-'));
  tmpDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

function runCli(dir: string, ...flags: string[]): { status: number; stdout: string } {
  const script = path.join(root, 'scripts/verify-public-hygiene.mjs');
  try { return { status: 0, stdout: execFileSync(process.execPath, [script, '--root', dir, ...flags], { encoding: 'utf8', stdio: 'pipe' }) }; }
  catch (error) {
    // execFileSync 抛出的错误对象带退出码与已捕获的 stdout
    const failure = error as { status: number; stdout: string };
    return { status: failure.status, stdout: failure.stdout };
  }
}

describe('公开卫生体检脚本', () => {
  it('对当前仓库的体检结果为零项', () => {
    expect(audit(root).findings).toEqual([]);
  });

  it('测试中的 shellSource() 源码字面量断言引用计数只降不升（上限 111）', () => {
    const testFiles = fs
      .readdirSync(path.join(root, 'tests'))
      .filter(f => f.endsWith('.test.ts') && f !== 'ac-012-public-hygiene.test.ts');
    let refs = 0;
    for (const file of testFiles) {
      const content = fs.readFileSync(path.join(root, 'tests', file), 'utf8');
      refs += (content.match(/shellSource\(/g) ?? []).length;
    }
    expect(refs).toBeLessThanOrEqual(111);
  });

  it('命令行入口：零项时退出码 0，命中时退出码 1', () => {
    const clean = fixture({ 'package.json': '{"version":"1.0.0"}', 'src/main.ts': 'export const x = 1;\n' });
    const dirty = fixture({ 'package.json': '{"version":"1.0.0"}', 'docs/notes.md': 'local\n', 'src/main.ts': 'export const x = 1;\n' });
    const json = runCli(clean, '--json');
    expect(json.status).toBe(0);
    expect(JSON.parse(json.stdout).findings).toEqual([]);
    const failed = runCli(dirty);
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain('A 私密路径被追踪');
  });

  it('归档成员解包：tar.gz 成员里的本机路径被识别，干净归档不报', () => {
    const dir = fixture({ 'src/main.ts': 'export const x = 1;\n', 'evidence.tar.gz': '' });
    fs.writeFileSync(path.join(dir, 'evidence.tar.gz'), tarGz([{ name: 'pkg/', directory: true }, { name: 'pkg/log.txt', data: `root = 'E:${'\\Project\\'}demo${'\\docs\\tmp'}${'\\build'}'\n` }]));
    const members = (base: string) => audit(base).findings.filter(f => f.file.startsWith('evidence.tar.gz::')).map(f => [f.file, f.category]);
    expect(members(dir)).toEqual([['evidence.tar.gz::pkg/log.txt', 'C 本机绝对路径']]);
    fs.writeFileSync(path.join(dir, 'evidence.tar.gz'), tarGz([{ name: 'pkg/log.txt', data: 'plain\n' }]));
    expect(members(dir)).toEqual([]);
  });

  it('归档成员解包：短名、ustar 前缀、GNU 长文件名与 PAX 扩展头四种成员名写法都读得出来', () => {
    const long = `pkg/${'nested/'.repeat(18)}deep.txt`;
    expect(archiveMembers(tarGz([{ name: 'a.txt', data: 'one\n' }])).map(m => [m.member, m.text])).toEqual([['a.txt', 'one\n']]);
    expect(archiveMembers(tarGz([{ name: 'pkg/b.txt', data: 'two\n', long: 'prefix' }])).map(m => m.member)).toEqual(['pkg/b.txt']);
    expect(archiveMembers(tarGz([{ name: long, data: 'plain\n', long: 'gnu' }])).map(m => m.member)).toEqual([long]);
    expect(archiveMembers(tarGz([{ name: long, data: 'plain\n', long: 'pax' }])).map(m => [m.member, m.text])).toEqual([[long, 'plain\n']]);
    // 目录项夹在扩展头之后：长目录名不得串到下一个文件上
    expect(archiveMembers(tarGz([{ name: 'pkg/', directory: true }, { name: long, data: 'x', long: 'pax' }, { name: 'c.txt', data: 'three\n' }])).map(m => m.member)).toEqual([long, 'c.txt']);
  });

  it('归档成员：登记的上游公开身份路径放行，登记之外的用户名仍报', () => {
    const dir = fixture({ 'compliance/third-party-sources/elkjs/README.md': 'notes\n' });
    fs.mkdirSync(path.join(dir, 'upstream'), { recursive: true });
    // 归档在进程内按字节构造（与本文件其它用例同一做法）：外呼系统 tar 既受平台差异影响（Windows 的 bsdtar 与 GNU tar
    // 输出格式不同），也会在本机临时目录上撞上「打不开输出文件」的输入输出错误——那是环境问题，不是被检行为。
    const archive = path.join(dir, 'compliance/third-party-sources/elkjs/elkjs-0.9.3-ziedit-source.1.source.tar.gz');
    fs.writeFileSync(path.join(dir, 'upstream', 'Jenkinsfile'), `mountPath: /home/${'jenkins'}/.m2/repository\n`);
    fs.writeFileSync(archive, tarGz([{ name: 'Jenkinsfile', data: `mountPath: /home/${'jenkins'}/.m2/repository\n` }]));
    expect(audit(dir).findings).toEqual([]);
    fs.writeFileSync(path.join(dir, 'upstream', 'Jenkinsfile'), `mountPath: /home/${'someone'}/.m2/repository\n`);
    fs.writeFileSync(archive, tarGz([{ name: 'Jenkinsfile', data: `mountPath: /home/${'someone'}/.m2/repository\n` }]));
    expect(audit(dir).findings.map(f => [f.file, f.category])).toEqual([['compliance/third-party-sources/elkjs/elkjs-0.9.3-ziedit-source.1.source.tar.gz::Jenkinsfile', 'C 本机绝对路径']]);
  });

  it('夹具：同类工具名出现在注释、文案或文件名里即识别，普通词汇不误报', () => {
    const rival = `${'Ty'}pora`;
    const dir = fixture({
      'src/a.ts': `// 对标 ${rival}\nexport const a = 1;\n`,
      'README.md': `# demo\nworks like ${'Obsi'}dian\n`,
      [`tests/md-${rival.toLowerCase()}-x.test.ts`]: 'export {};\n',
      'src/b.ts': 'export const cursor = 1; // atomic\n',
    });
    const hits = audit(dir).findings.filter(f => f.category === 'G 同类工具名').map(f => f.file).sort();
    expect(hits).toEqual(['README.md', 'src/a.ts', `tests/md-${rival.toLowerCase()}-x.test.ts`]);
  });

  it('夹具：私密路径、占位文件、死文件、内部路径、本机路径、凭据、考古注释、版本不一致与零引用模块全部被识别', () => {
    const dir = fixture({
      'package.json': '{"version":"1.0.0"}',
      'src-tauri/Cargo.toml': '[package]\nversion = "1.0.1"\n',
      'src-tauri/tauri.conf.json': '{"version":"1.0.0"}',
      'README.md': '# demo\n工程版本 1.0.0。\n',
      'README.en.md': '# demo\nEngineering version 1.0.0.\n',
      'website/index.html': '<span class="version">v1.0.0</span>',
      'SECURITY.md': '项目处于 1.0.0 发布阶段。',
      'docs/CHANGELOG.md': '# 更新日志\n\n## 1.0.0 - 2026-11-18\n',
      '.ignore': '.claude\n',
      'docs/notes.md': 'local\n',
      'src/placeholder/.gitkeep': '',
      'src/shell/wysiwyg-leave.ts': 'export const dead = 1;\n',
      'scripts/leak.mjs': INTERNAL_PATH_LINE,
      'src/machine.ts': MACHINE_PATH_LINE,
      'src/machine-escaped.ts': 'const p = "E:\\\\Apps\\\\ZiEdit\\\\x";\nexport const w = 1;\n',
      'src/secret.ts': SECRET_LINE,
      'src/history.ts': '// 批 3：修前每次全量重读（008 规则 5 v0.6）\nexport const z = 1;\n',
      'src/orphan.ts': 'export const alone = 1;\n',
      'src/main.ts': "import { y } from './machine';\nimport { z } from './history';\nimport { key } from './secret';\nconsole.log(y, z, key);\n",
    });
    const { findings } = audit(dir);
    const hit = (category: string, file: string) => findings.some(f => f.category.startsWith(category) && f.file === file);
    expect(hit('A 私密路径', '.ignore')).toBe(true);
    expect(hit('A 私密路径', 'docs/notes.md')).toBe(true);
    expect(hit('A 占位文件', 'src/placeholder/.gitkeep')).toBe(true);
    expect(hit('A 已删除的死文件', 'src/shell/wysiwyg-leave.ts')).toBe(true);
    expect(hit('B 内部资料路径', 'scripts/leak.mjs')).toBe(true);
    expect(hit('C 本机绝对路径', 'src/machine.ts')).toBe(true);
    expect(hit('C 本机绝对路径', 'src/machine-escaped.ts')).toBe(true);
    expect(hit('C 凭据', 'src/secret.ts')).toBe(true);
    expect(findings.filter(f => f.file === 'src/history.ts').map(f => f.category)).toEqual(expect.arrayContaining([expect.stringMatching(/^D 考古注释（批次/)]));
    expect(hit('E 版本号不一致', 'src-tauri/Cargo.toml')).toBe(true);
    expect(hit('F 零引用模块', 'src/orphan.ts')).toBe(true);
    expect(hit('F 零引用模块', 'src/main.ts')).toBe(false);
  });

  it('夹具：网页多处 .version 节点含一处滞后版本号必被拦截，全部一致时不报', () => {
    const html = (first: string, second: string) =>
      `<a class="version">v${first}</a><p class="footer-version">v${second}</p>`;
    const dir = fixture({
      'package.json': '{"version":"1.0.1"}',
      'website/index.html': html('1.0.1', '1.0.0'),
    });
    expect(audit(dir).findings).toEqual([
      expect.objectContaining({ category: 'E 版本号不一致', file: 'website/index.html' }),
    ]);
    fs.writeFileSync(path.join(dir, 'website/index.html'), html('1.0.1', '1.0.1'));
    expect(audit(dir).findings).toEqual([]);
    // 空版本节点同样不得放行
    fs.writeFileSync(path.join(dir, 'website/index.html'), '<span class="version"> </span>');
    expect(audit(dir).findings.some(f => f.category.startsWith('E '))).toBe(true);
  });

  it('夹具：第三方版本号说明、占位用户名路径与真实测试文件路径不算残留', () => {
    const dir = fixture({
      'package.json': '{"version":"1.0.0"}',
      'src/main.ts': [
        '// Octicons mark-github 16，primer/octicons v19.19.0，MIT',
        '// 对应 tests/ac-001-cli-open.test.ts 的回归',
        "const fixturePath = '/home/u/proj/a.ts';",
        'export const x = 1;',
      ].join('\n'),
    });
    expect(audit(dir).findings).toEqual([]);
  });
});

describe('仓库公私边界与版本一致性', () => {
  it('.ignore、占位文件与已删除的死文件不在追踪清单里', () => {
    const banned = tracked.filter(file => file === '.ignore' || file.endsWith('.gitkeep') || file === 'src/shell/wysiwyg-leave.ts' || file === 'tests/ac-007-ir-leave.test.ts');
    expect(banned).toEqual([]);
    expect(tracked.filter(file => file.startsWith('docs/')).sort()).toEqual(['docs/CHANGELOG.md', 'docs/USER-GUIDE.md']);
  });

  it('三处工程版本号与全部公开文档统一为同一版本', () => {
    const pkg = JSON.parse(read('package.json')).version as string;
    expect(pkg).toMatch(/^\d+\.\d+\.\d+$/);
    expect(read('src-tauri/Cargo.toml')).toMatch(new RegExp(`^version = "${pkg.replace(/\./g, '\\.')}"$`, 'm'));
    expect(JSON.parse(read('src-tauri/tauri.conf.json')).version).toBe(pkg);
    expect(read('README.md')).toContain(`工程版本 ${pkg}。`);
    expect(read('README.en.md')).toContain(`Engineering version ${pkg}.`);
    expect(read('website/index.html')).toContain(`class="version">v${pkg}<`);
    expect(read('SECURITY.md')).toContain(`${pkg} 发布阶段`);
    expect(read('docs/CHANGELOG.md')).toMatch(new RegExp(`^## ${pkg.replace(/\./g, '\\.')} - \\d{4}-\\d{2}-\\d{2}$`, 'm'));
  });

  it('公开文档与应用内帮助对 Markdown 三态、默认形态与右键菜单的描述一致', () => {
    const zhDocs = [read('README.md'), read('docs/USER-GUIDE.md'), read('website/index.html'), read('src/common/i18n/zh-CN.ts')].join('\n');
    const enDocs = [read('README.en.md'), read('docs/USER-GUIDE.md'), read('website/index.html'), read('src/common/i18n/en-US.ts')].join('\n');
    for (const doc of [read('README.md'), read('docs/USER-GUIDE.md')]) expect(doc).toContain('源码 | 预览 | 即时');
    for (const doc of [read('README.en.md'), read('docs/USER-GUIDE.md')]) expect(doc).toContain('Source | Preview | Instant');
    const site = read('website/index.html');
    expect(site).toContain('预览、即时渲染与源码三种形态，默认以预览打开');
    expect(site).toContain('Preview, Instant Rendering and Source modes, opening in Preview by default');
    expect(zhDocs).toContain('默认以预览打开');
    expect(enDocs).toContain('open in Preview by default');
    expect(zhDocs).not.toMatch(/右键「Markdown 模式」|Markdown 模式 ▸/);
    expect(enDocs).not.toMatch(/Markdown Modes in the editor context menu|Markdown mode ▸/);
    for (const feature of ['[TOC]', 'Front Matter', '打字机模式', 'Ctrl+K']) expect(read('docs/USER-GUIDE.md')).toContain(feature);
    expect(read('docs/USER-GUIDE.md')).toContain('Alt+单击');
  });

  it('第三方声明里的合规证据路径都带 compliance/ 前缀', () => {
    const notices = read('THIRD-PARTY-NOTICES.md');
    const unprefixed = [...notices.matchAll(/(?<!compliance\/)(?<!public\/)\b(third-party-sources|asset-provenance|font-licenses)\/[A-Za-z0-9_./-]*/g)].map(m => m[0]);
    expect(unprefixed).toEqual([]);
    expect(notices).not.toContain(`docs/${'tmp'}`);
  });
});

describe('历史扫描（--history，本地合成仓库）', () => {
  // 种子字面量用拼接写出：本文件自身也是受检的公开文件
  const SECRET = `${'AKIA'}ABCDEFGHIJKLMNOP`;
  const GH_PAT = `${'github_pat_'}AAAAAAAAAAAAAAAAAAAAAAAA${'BBBBBBBBBBBBBBBBBBBB'}${'CCCC'}1`;
  const MACHINE = `const home = 'C:${'\\Users\\'}Administrator${'\\app'}';\n`;
  const INTERNAL = `see docs/${'tmp'}/notes and ${'归'}${'线'} 表格\n`;
  const RIVAL = `// 对标 ${'Typ'}${'ora'}\n`;

  function git(dir: string, ...args: string[]): void {
    execFileSync('git', args, { cwd: dir });
  }

  /** 合成仓库：内容全部自造，建在 os.tmpdir() 下，由 afterAll 统一删除 */
  function makeRepo(leak: boolean): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ziedit-hygiene-hist-'));
    tmpDirs.push(dir);
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 'fixture@example.com');
    git(dir, 'config', 'user.name', 'fixture');
    fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n\n工程版本 1.0.0。\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', leak ? `init v1.0.0\n\n背景：${INTERNAL}` : 'init v1.0.0');
    if (leak) {
      fs.writeFileSync(path.join(dir, 'leak.py'), `${RIVAL}${MACHINE}`);
      fs.writeFileSync(path.join(dir, 'secret.mjs'), SECRET_LINE);
      fs.writeFileSync(path.join(dir, 'cred.ps1'), MACHINE);
      fs.writeFileSync(path.join(dir, 'scan.sh'), INTERNAL);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-qm', 'add helper scripts');
      git(dir, 'tag', '-a', 'v9.9.9', '-m', `release v9.9.9\n\n发件目录：${'C:' + '\\Users\\'}Administrator${'\\out'}`);
      fs.rmSync(path.join(dir, 'leak.py'), { force: true });
      fs.rmSync(path.join(dir, 'secret.mjs'), { force: true });
      fs.rmSync(path.join(dir, 'cred.ps1'), { force: true });
      fs.rmSync(path.join(dir, 'scan.sh'), { force: true });
      git(dir, 'add', '-A');
      git(dir, 'commit', '-qm', 'remove helper scripts');
      // 非公开本地引用：不带 --history 参数就绝不扫它
      git(dir, 'checkout', '-q', '-b', 'secret-local');
      fs.writeFileSync(path.join(dir, 'data.bin'), `token=${GH_PAT}\n`);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-qm', 'local only');
      git(dir, 'checkout', '-q', 'main');
    }
    return dir;
  }

  function runHistoryCli(dir: string, ...refs: string[]): { status: number; stdout: string } {
    const script = path.join(root, 'scripts/verify-public-hygiene.mjs');
    try { return { status: 0, stdout: execFileSync(process.execPath, [script, '--root', dir, '--history', ...refs, '--json'], { encoding: 'utf8', stdio: 'pipe' }) }; }
    catch (error) {
      const failure = error as { status: number; stdout: string };
      return { status: failure.status, stdout: failure.stdout };
    }
  }

  it('候选工作树：未提交的命中文件在当前树体检中被识别，清掉后归零', () => {
    const dir = makeRepo(false);
    expect(audit(dir).findings).toEqual([]);
    fs.writeFileSync(path.join(dir, 'README.md'), `# demo\ndocs/${'tmp'}/x\n`);
    expect(audit(dir).findings.length).toBeGreaterThan(0);
  });

  it('公开引用历史里已删除的路径仍被扫描：.py/.mjs/.ps1/.sh 命中必须报，干净仓库必须不报', () => {
    const leaky = runHistoryCli(makeRepo(true), 'main');
    const findings = JSON.parse(leaky.stdout).findings as Array<{ ref: string; path: string; rule: string; type: string }>;
    const rulesFor = (file: string) => findings.filter(f => f.path === file).map(f => f.rule);
    expect(rulesFor('leak.py')).toEqual(expect.arrayContaining(['C1', 'G1']));
    expect(rulesFor('secret.mjs')).toContain('C2(AWS access key)');
    expect(rulesFor('cred.ps1')).toContain('C1');
    expect(rulesFor('scan.sh')).toContain('B1');
    const clean = runHistoryCli(makeRepo(false), 'main');
    expect(clean.status).toBe(0);
    expect(JSON.parse(clean.stdout).findings).toEqual([]);
  }, 30_000);

  it('提交说明与附注标签说明里的内部术语 / 本机路径被扫描：脱敏只含行号，干净仓库必须不报', () => {
    const dir = makeRepo(true);
    const { status, stdout } = runHistoryCli(dir, 'main', 'v9.9.9');
    const findings = JSON.parse(stdout).findings as Array<{ ref: string; type: string; rule: string; line: number; path: string }>;
    const tags = findings.filter(f => f.type === 'tag-message');
    const msgs = findings.filter(f => f.type === 'commit-message');
    expect(status).toBe(1);
    expect(tags.map(f => f.rule)).toContain('C1');
    expect(msgs.map(f => f.rule)).toContain('B1');
    for (const f of [...tags, ...msgs]) { expect(f.path).toBe('(message)'); expect(typeof f.line).toBe('number'); }

    const clean = makeRepo(false);
    git(clean, 'tag', '-a', 'v9.9.9', '-m', 'release v9.9.9\n\nclean notes');
    const ok = runHistoryCli(clean, 'main', 'v9.9.9');
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout).findings).toEqual([]);
  }, 30_000);

  it('非公开本地引用（secret-local）里的命中不被报告：不传入该引用就不扫，传入才扫', () => {
    const dir = makeRepo(true);
    const hidden = JSON.parse(runHistoryCli(dir, 'main', 'v9.9.9').stdout) as { findings: Array<{ ref: string }>; refs: Array<{ ref: string }> };
    expect(hidden.refs.map(r => r.ref)).toEqual(['main', 'v9.9.9']);
    expect(hidden.findings.some(f => f.ref === 'secret-local')).toBe(false);
    const shown = runHistoryCli(dir, 'main', 'v9.9.9', 'secret-local');
    const shownFindings = JSON.parse(shown.stdout).findings as Array<{ ref: string; type: string; rule: string }>;
    expect(shown.status).toBe(1);
    const binary = shownFindings.filter(f => f.ref === 'secret-local' && f.type === 'binary-strings');
    expect(binary.map(f => f.rule)).toContain('C2(GitHub token)');
  });

  it('文本类型表驱动：表内扩展名的中文禁词按文本命中，表外扩展名按二进制处理不产生中文命中', () => {
    // 只种中文禁词：二进制 strings 提取（ASCII/UTF-16LE）捞不到 UTF-8 中文，
    // 因此该断言只在扩展名被当作文本读入时才可能通过——反例：把扩展名移出文本表
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ziedit-hygiene-hist-'));
    tmpDirs.push(dir);
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 'fixture@example.com');
    git(dir, 'config', 'user.name', 'fixture');
    fs.writeFileSync(path.join(dir, 'icon.svg'), `<svg xmlns="http://www.w3.org/2000/svg"><text>${'归'}${'线'} 规划</text></svg>\n`);
    fs.writeFileSync(path.join(dir, 'notes.dat'), `${'归'}${'线'} 规划\n`);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'assets');
    const { status, stdout } = runHistoryCli(dir, 'main');
    expect(status).toBe(1);
    const findings = JSON.parse(stdout).findings as Array<{ path: string; rule: string; type: string }>;
    const svg = findings.filter(f => f.path === 'icon.svg');
    expect(svg.map(f => f.rule)).toContain('B1');
    expect(svg.every(f => f.type === 'blob')).toBe(true);
    expect(findings.some(f => f.path === 'notes.dat')).toBe(false);
    expect(stdout).not.toContain(`${'归'}${'线'}`);
  });

  it('历史扫描：已提交归档的成员被解包扫描，命中按 archive-member 记录且脱敏', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ziedit-hygiene-hist-'));
    tmpDirs.push(dir);
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 'fixture@example.com');
    git(dir, 'config', 'user.name', 'fixture');
    fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n');
    fs.writeFileSync(path.join(dir, 'log.txt'), `root = 'E:${'\\Project\\'}demo${'\\out'}'\n`);
    fs.writeFileSync(path.join(dir, 'evidence.tar.gz'), tarGz([{ name: 'log.txt', data: `root = 'E:${'\\Project\\'}demo${'\\out'}'\n` }]));
    fs.rmSync(path.join(dir, 'log.txt'));
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'archive');
    const { status, stdout } = runHistoryCli(dir, 'main');
    expect(status).toBe(1);
    const findings = JSON.parse(stdout).findings as Array<{ path: string; rule: string; type: string }>;
    expect(findings.map(f => [f.path, f.rule, f.type])).toEqual([['evidence.tar.gz::log.txt', 'C1', 'archive-member']]);
    expect(stdout).not.toContain(`${'\\Project\\'}demo`);
  });

  it('输出脱敏：结果里绝不含种下的秘密与本机路径原值', () => {
    const { stdout } = runHistoryCli(makeRepo(true), 'main', 'v9.9.9', 'secret-local');
    for (const banned of [SECRET, GH_PAT, `C:${'\\Users\\'}Administrator`, `docs/${'tmp'}`, `${'Typ'}pora`]) expect(stdout).not.toContain(banned);
    expect(stdout).toContain('"rule"');
  });
});
