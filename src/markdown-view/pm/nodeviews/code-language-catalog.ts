/**
 * 离线语言候选目录：围栏语言补全的唯一数据源。
 *
 * 目录只存静态字符串，不碰 DOM、不引第三方语言包——补全列表在输入第一下就必须出来，
 * 不能等异步加载。`id` 是要写进围栏 `attrs.lang` 的规范名，`aliases` 只用于匹配与归一。
 */
export interface CodeLanguageEntry {
  id: string;
  label: string;
  aliases: readonly string[];
  popular?: boolean;
}

/**
 * `popular` 决定空输入时的推荐顺序，不代表语言优劣；
 * 其余条目按展示名字典序兜底，保证列表顺序稳定可预期。
 */
export const CODE_LANGUAGE_CATALOG: readonly CodeLanguageEntry[] = [
  { id: 'javascript', label: 'JavaScript', aliases: ['js', 'mjs', 'cjs', 'node'], popular: true },
  { id: 'typescript', label: 'TypeScript', aliases: ['ts', 'mts', 'cts'], popular: true },
  { id: 'python', label: 'Python', aliases: ['py', 'py3', 'python3'], popular: true },
  { id: 'bash', label: 'Bash / Shell', aliases: ['sh', 'shell', 'zsh', 'ksh'], popular: true },
  { id: 'json', label: 'JSON', aliases: ['jsonc', 'json5'], popular: true },
  { id: 'yaml', label: 'YAML', aliases: ['yml'], popular: true },
  { id: 'html', label: 'HTML', aliases: ['htm'], popular: true },
  { id: 'css', label: 'CSS', aliases: ['scss', 'sass', 'less'], popular: true },
  { id: 'markdown', label: 'Markdown', aliases: ['md', 'mdown', 'mkd'], popular: true },
  { id: 'sql', label: 'SQL', aliases: ['mysql', 'postgres', 'postgresql', 'sqlite'], popular: true },
  { id: 'go', label: 'Go', aliases: ['golang'], popular: true },
  { id: 'rust', label: 'Rust', aliases: ['rs'], popular: true },
  { id: 'java', label: 'Java', aliases: [], popular: true },
  { id: 'cpp', label: 'C / C++', aliases: ['c', 'c++', 'cc', 'cxx', 'h', 'hpp', 'hxx'], popular: true },
  { id: 'plaintext', label: 'Plain Text', aliases: ['plain', 'text', 'txt'], popular: true },

  { id: 'xml', label: 'XML', aliases: ['plist', 'xsl', 'xslt'] },
  { id: 'kotlin', label: 'Kotlin', aliases: ['kt', 'kts'] },
  { id: 'swift', label: 'Swift', aliases: [] },
  { id: 'ruby', label: 'Ruby', aliases: ['rb'] },
  { id: 'php', label: 'PHP', aliases: [] },
  { id: 'csharp', label: 'C#', aliases: ['cs', 'c#', 'dotnet'] },
  { id: 'objective-c', label: 'Objective-C', aliases: ['objc', 'objectivec', 'm', 'mm'] },
  { id: 'scala', label: 'Scala', aliases: [] },
  { id: 'dart', label: 'Dart', aliases: [] },
  { id: 'lua', label: 'Lua', aliases: [] },
  { id: 'perl', label: 'Perl', aliases: ['pl', 'pm'] },
  { id: 'r', label: 'R', aliases: ['rscript'] },
  { id: 'matlab', label: 'MATLAB', aliases: [] },
  { id: 'ini', label: 'INI / Config', aliases: ['cfg', 'conf', 'properties'] },
  { id: 'toml', label: 'TOML', aliases: ['tml'] },
  { id: 'graphql', label: 'GraphQL', aliases: ['gql'] },
  { id: 'dockerfile', label: 'Dockerfile', aliases: ['dock', 'docker'] },
  { id: 'docker-compose', label: 'Docker Compose', aliases: ['dockercompose', 'compose', 'dc'] },
  { id: 'makefile', label: 'Makefile', aliases: ['make', 'mk', 'gnumake'] },
  { id: 'nginx', label: 'Nginx', aliases: ['nginxconf'] },
  { id: 'apache', label: 'Apache', aliases: ['apacheconf', 'httpd'] },
  { id: 'powershell', label: 'PowerShell', aliases: ['ps1', 'pwsh', 'psm1'] },
  { id: 'vim', label: 'Vim Script', aliases: ['vimscript', 'viml'] },
  { id: 'diff', label: 'Diff / Patch', aliases: ['patch'] },
  { id: 'http', label: 'HTTP', aliases: ['https'] },
  { id: 'jsx', label: 'JSX', aliases: [] },
  { id: 'tsx', label: 'TSX', aliases: [] },
  { id: 'vue', label: 'Vue', aliases: ['vuejs'] },
  { id: 'svelte', label: 'Svelte', aliases: [] },
  { id: 'solidity', label: 'Solidity', aliases: ['sol'] },
  { id: 'elixir', label: 'Elixir', aliases: ['ex', 'exs'] },
  { id: 'erlang', label: 'Erlang', aliases: ['erl'] },
  { id: 'haskell', label: 'Haskell', aliases: ['hs'] },
  { id: 'clojure', label: 'Clojure', aliases: ['clj', 'cljs', 'cljc'] },
  { id: 'julia', label: 'Julia', aliases: ['jl'] },
  { id: 'latex', label: 'LaTeX', aliases: ['tex', 'sty', 'cls'] },
  { id: 'mermaid', label: 'Mermaid', aliases: ['mmd'] },
  { id: 'csv', label: 'CSV', aliases: ['tsv'] },
  { id: 'bat', label: 'Batch', aliases: ['batch', 'cmd'] },
  { id: 'groovy', label: 'Groovy', aliases: ['gradle'] },
  { id: 'cuda', label: 'CUDA', aliases: ['cu'] },
  { id: 'protobuf', label: 'Protocol Buffers', aliases: ['proto'] },
  { id: 'assembly', label: 'Assembly', aliases: ['asm', 'nasm'] },
  { id: 'terraform', label: 'Terraform', aliases: ['tf', 'hcl'] },
  { id: 'zig', label: 'Zig', aliases: [] },
  { id: 'fish', label: 'Fish Shell', aliases: [] },
  { id: 'vbnet', label: 'Visual Basic', aliases: ['vb', 'vbs'] },
];

/** 同档内先常见后字典序；字典序用码点比较，避免不同机器的区域设置改变列表顺序。 */
function compareEntries(a: CodeLanguageEntry, b: CodeLanguageEntry): number {
  if (!!a.popular !== !!b.popular) return a.popular ? -1 : 1;
  if (a.label === b.label) return 0;
  return a.label < b.label ? -1 : 1;
}

/**
 * 增量过滤：精确命中 > 主名/展示名前缀 > 别名前缀 > 子串。
 * 用户敲的是别名（`py`）时希望规范语言（Python）直接置顶，所以档位优先于常见度。
 */
export function filterCodeLanguages(query: string, limit = 12): CodeLanguageEntry[] {
  const q = query.trim().toLowerCase();
  const cap = Math.max(0, Math.trunc(limit));
  if (q === '') return CODE_LANGUAGE_CATALOG.slice().sort(compareEntries).slice(0, cap);

  const matched: Array<{ entry: CodeLanguageEntry; rank: number }> = [];
  for (const entry of CODE_LANGUAGE_CATALOG) {
    const label = entry.label.toLowerCase();
    let rank = -1;
    if (entry.id === q || entry.aliases.includes(q)) rank = 0;
    else if (entry.id.startsWith(q) || label.startsWith(q)) rank = 1;
    else if (entry.aliases.some(alias => alias.startsWith(q))) rank = 2;
    else if (entry.id.includes(q) || label.includes(q) || entry.aliases.some(alias => alias.includes(q))) rank = 3;
    if (rank >= 0) matched.push({ entry, rank });
  }

  matched.sort((a, b) => a.rank - b.rank || compareEntries(a.entry, b.entry));
  return matched.slice(0, cap).map(match => match.entry);
}

/** 围栏输入规则只做「别名归一」：目录里没有的原值保持用户自定义，因此这里返回 null 而不是兜底名。 */
const CANONICAL_BY_NAME = new Map<string, string>();
for (const entry of CODE_LANGUAGE_CATALOG) {
  CANONICAL_BY_NAME.set(entry.id, entry.id);
  for (const alias of entry.aliases) CANONICAL_BY_NAME.set(alias, entry.id);
}

export function canonicalCodeLanguage(input: string): string | null {
  return CANONICAL_BY_NAME.get(input.trim().toLowerCase()) ?? null;
}
