//! search_ignore —— 跨文件搜索用的 `.gitignore` 规则匹配。纯 Rust，不依赖 tauri 运行时。
//! 规则按目录分层：每个 `.gitignore` 只管它所在目录之下的路径；求值时从外层到内层逐份匹配，
//! 后命中的裁决覆盖先命中的（`!pattern` 能把外层忽略掉的路径重新放行）。目录本身被忽略后不再
//! 进入其中（git 语义：父目录被排除后，里面的文件无法用 `!` 重新放行）。
//! 支持的语法：空行与 `#` 注释、尾部空格、`!` 放行、`/` 结尾只匹配目录、含 `/` 的规则锚定在
//! 规则文件所在目录（否则匹配任意层）、`*`、`?`、`**`、`[...]` 字符类与 `\` 转义。
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// 一条规则：正则只匹配相对规则文件所在目录的路径（分隔符统一为 `/`）
struct IgnoreRule {
    regex: regex::Regex,
    negated: bool,
    /// 以 `/` 结尾的规则只匹配目录
    dir_only: bool,
}

/// 一份 `.gitignore` 解析出的规则表
pub struct IgnoreStack {
    base_dir: PathBuf,
    rules: Vec<IgnoreRule>,
}

impl IgnoreStack {
    /// `.gitignore` 读取上限：一次搜索可能读成百上千份规则文件，单份的体积与规则条数都要封顶
    pub const MAX_BYTES: u64 = 1024 * 1024;
    pub const MAX_RULES: usize = 10_000;

    /// 读取并解析 `dir/.gitignore`。
    /// 返回值区分三种情况：`Ok(None)` 是「没有可用的规则文件」（不存在，或不是非链接的普通文件）；
    /// `Ok(Some(..))` 是读到了规则；`Err(..)` 是读取失败（IO 错误、超过大小上限、非 UTF-8），
    /// 交由调用方记入跳过明细，绝不静默吞掉。
    pub fn load(dir: &Path) -> Result<Option<Self>, String> {
        let path = dir.join(".gitignore");
        let meta = match std::fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            // 不存在不是错误：目录里本来就可能没有规则文件
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.to_string()),
        };
        if !plain_file(meta.is_symlink(), meta.is_dir(), meta.is_file()) {
            return Ok(None);
        }
        let file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
        // 打开后再核对一次文件类型：`symlink_metadata` 与 `open` 之间路径可能被换掉（例如换成会阻塞
        // 读取的 FIFO）；拿已打开句柄自身的元数据核对，不依赖路径上的第二次解析
        let opened = file.metadata().map_err(|e| e.to_string())?;
        if !plain_file(opened.is_symlink(), opened.is_dir(), opened.is_file()) {
            return Ok(None);
        }
        // 多读 1 字节判定超限：恰好等于上限的规则文件照常生效
        let mut bytes = Vec::new();
        let mut limited = std::io::Read::take(file, Self::MAX_BYTES + 1);
        std::io::Read::read_to_end(&mut limited, &mut bytes).map_err(|e| e.to_string())?;
        if bytes.len() as u64 > Self::MAX_BYTES {
            return Err(format!(
                "gitignore exceeds the {}-byte limit",
                Self::MAX_BYTES
            ));
        }
        let text =
            String::from_utf8(bytes).map_err(|_| String::from("gitignore is not valid UTF-8"))?;
        let rules = parse(&text);
        Ok((!rules.is_empty()).then(|| Self {
            base_dir: dir.to_path_buf(),
            rules,
        }))
    }

    /// 目录 `dir` 生效的规则链：父目录的链加上它自己的 `.gitignore`。
    /// 读取失败不进链、也不吞掉：错误原样上抛，由目录遍历记入跳过明细
    pub fn chain_under(parent: &[Arc<Self>], dir: &Path) -> Result<Vec<Arc<Self>>, String> {
        let mut chain = parent.to_vec();
        if let Some(stack) = Self::load(dir)? {
            chain.push(Arc::new(stack));
        }
        Ok(chain)
    }

    /// `path` 是否被规则链忽略。规则链须由外到内排列
    pub fn is_ignored(chain: &[Arc<Self>], path: &Path, is_dir: bool) -> bool {
        let mut ignored = false;
        for stack in chain {
            if let Some(decision) = stack.decision(path, is_dir) {
                ignored = decision;
            }
        }
        ignored
    }

    /// 本份规则对 `path` 的裁决：`Some(true)` 忽略、`Some(false)` 放行、`None` 没有规则命中
    fn decision(&self, path: &Path, is_dir: bool) -> Option<bool> {
        let relative = path.strip_prefix(&self.base_dir).ok()?;
        let relative = slash_separated(relative);
        let mut decision = None;
        for rule in &self.rules {
            if rule.dir_only && !is_dir {
                continue;
            }
            if rule.regex.is_match(&relative) {
                decision = Some(!rule.negated);
            }
        }
        decision
    }
}

/// 相对路径统一成 `/` 分隔（Windows 的 `\` 不参与匹配）
fn slash_separated(relative: &Path) -> String {
    let mut out = String::new();
    for component in relative.components() {
        if !out.is_empty() {
            out.push('/');
        }
        out.push_str(&component.as_os_str().to_string_lossy());
    }
    out
}

/// 解析 `.gitignore` 文本；无法编译的规则行跳过（与 git 一样不匹配任何路径），规则条数封顶
fn parse(text: &str) -> Vec<IgnoreRule> {
    text.lines()
        .filter_map(compile_line)
        .take(IgnoreStack::MAX_RULES)
        .collect()
}

/// 这个形态的文件才值得打开读规则：只读非链接的普通文件。符号链接不跟随（规则文件可能指向
/// 项目之外），FIFO 与设备文件在 Unix 上打开 / 读取会阻塞搜索。参数取自 `symlink_metadata`
/// （不跟随链接），写成纯函数让全部分支在任何平台都可测。
fn plain_file(is_symlink: bool, is_dir: bool, is_file: bool) -> bool {
    let _ = is_dir; // 目录不是普通文件，由 is_file 排除；参数齐全便于测试逐项断言
    !is_symlink && is_file
}

fn compile_line(raw: &str) -> Option<IgnoreRule> {
    let line = raw.trim_end_matches('\r');
    // 注释只看第一个字符：前面带空格的 `#` 是模式的一部分（git 同口径），空行才是空的
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let pattern = trim_trailing_spaces(line);
    let (negated, pattern) = match pattern.strip_prefix('!') {
        Some(rest) => (true, rest),
        None => (false, pattern),
    };
    let dir_only = pattern.ends_with('/');
    let pattern = pattern.strip_suffix('/').unwrap_or(pattern);
    if pattern.is_empty() {
        return None;
    }
    // 不含 `/` 的规则匹配任意层之下；含 `/` 的（开头的或中间的，包括 `**/x`、`x/**`）锚定在规则文件所在目录
    let anchored = pattern.contains('/');
    // 开头的 `/` 只表示锚定在规则文件所在目录
    let pattern = pattern.strip_prefix('/').unwrap_or(pattern);
    let body = glob_to_regex(pattern);
    let regex = if anchored {
        format!("^(?:{body})$")
    } else {
        format!("^(?:[^/]+/)*(?:{body})$")
    };
    // Windows 文件名不区分大小写，忽略规则同样不区分
    let regex = regex::RegexBuilder::new(&regex)
        .case_insensitive(cfg!(windows))
        .build()
        .ok()?;
    Some(IgnoreRule {
        regex,
        negated,
        dir_only,
    })
}

/// 去掉尾部空格与制表符；前面有转义反斜杠的空格是模式的一部分
fn trim_trailing_spaces(line: &str) -> &str {
    let bytes = line.as_bytes();
    let mut end = bytes.len();
    while end > 0 && matches!(bytes[end - 1], b' ' | b'\t') {
        if end >= 2 && bytes[end - 2] == b'\\' && (end < 3 || bytes[end - 3] != b'\\') {
            break;
        }
        end -= 1;
    }
    &line[..end]
}

/// 把一条模式翻译成正则片段（不含锚点），按 `/` 分段处理 `**`
fn glob_to_regex(pattern: &str) -> String {
    let segments: Vec<&str> = pattern.split('/').collect();
    let mut out = String::new();
    // 上一个分段后面还没输出的 `/`（紧跟着的 `**` 分段会把它吸收掉）
    let mut slash = false;
    for (i, segment) in segments.iter().enumerate() {
        let last = i + 1 == segments.len();
        if *segment == "**" {
            // 结尾的 `**`（`**`、`a/**`）匹配其后的一切；中间的（`**/x`、`a/**/b`）是零个或多个目录段
            if slash {
                out.push('/');
            }
            out.push_str(if last { ".*" } else { "(?:[^/]+/)*" });
            slash = false;
            continue;
        }
        if slash {
            out.push('/');
        }
        out.push_str(&segment_regex(segment));
        slash = !last;
    }
    out
}

/// 一个路径分段：`*` 不跨分段、`?` 占一个字符、`[...]` 字符类、`\` 转义，其余按字面量
fn segment_regex(segment: &str) -> String {
    let chars: Vec<char> = segment.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '*' => {
                out.push_str("[^/]*");
                i += 1;
            }
            '?' => {
                out.push_str("[^/]");
                i += 1;
            }
            '\\' if i + 1 < chars.len() => {
                out.push_str(&regex::escape(&chars[i + 1].to_string()));
                i += 2;
            }
            '[' => match char_class(&chars, i) {
                Some((class, next)) => {
                    out.push_str(&class);
                    i = next;
                }
                None => {
                    out.push_str("\\[");
                    i += 1;
                }
            },
            other => {
                out.push_str(&regex::escape(&other.to_string()));
                i += 1;
            }
        }
    }
    out
}

/// `[...]` 字符类（`[!...]` 取反，未转义的 `a-z` 是范围）。没有配对的 `]` 时不是字符类，返回 `None`
fn char_class(chars: &[char], start: usize) -> Option<(String, usize)> {
    let mut j = start + 1;
    let negated = j < chars.len() && chars[j] == '!';
    if negated {
        j += 1;
    }
    // `escaped`：这个字符来自 `\x`，即使本身是 `-` 也只是字面量，不构成范围
    let mut items: Vec<(char, bool)> = Vec::new();
    // 紧跟在左括号（或取反号）之后的 `]` 是普通字符
    if j < chars.len() && chars[j] == ']' {
        items.push((']', false));
        j += 1;
    }
    while j < chars.len() && chars[j] != ']' {
        if chars[j] == '\\' && j + 1 < chars.len() {
            items.push((chars[j + 1], true));
            j += 2;
        } else {
            items.push((chars[j], false));
            j += 1;
        }
    }
    if j >= chars.len() {
        return None;
    }
    let mut class = String::from("[");
    if negated {
        class.push('^');
    }
    for (k, &(item, escaped)) in items.iter().enumerate() {
        // 夹在两个成员之间的未转义 `-` 是范围连字符，原样保留（`[a-c]` 必须包含 b）；
        // 首尾的 `-` 与转义的 `\-` 都是字面量
        let range_hyphen = item == '-' && !escaped && k > 0 && k + 1 < items.len();
        if range_hyphen {
            class.push('-');
        } else if matches!(item, '&' | '~') {
            // `&` 与 `~` 在正则字符类里是集合运算符，按字面量转义
            class.push('\\');
            class.push(item);
        } else {
            class.push_str(&regex::escape(&item.to_string()));
        }
    }
    class.push(']');
    Some((class, j + 1))
}

#[cfg(test)]
mod tests {
    use super::{IgnoreStack, compile_line, glob_to_regex, parse};
    use std::path::{Path, PathBuf};

    /// 每个测试用例独占一个临时目录：测试并行运行，互不删到对方的规则文件
    fn dir(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "ziedit-search-ignore-{}-{name}",
            std::process::id()
        ))
    }

    /// 在独占的临时目录下建出 `.gitignore` 与若干空文件 / 目录
    fn fixture(name: &str, gitignore: &str, tree: &[&str]) -> PathBuf {
        let root = dir(name);
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join(".gitignore"), gitignore).unwrap();
        for entry in tree {
            let path = root.join(entry);
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            if entry.ends_with('/') {
                std::fs::create_dir_all(&path).unwrap();
            } else {
                std::fs::write(&path, b"").unwrap();
            }
        }
        root
    }

    fn ignored(root: &Path, entry: &str, is_dir: bool) -> bool {
        let chain = IgnoreStack::chain_under(&[], root).unwrap();
        IgnoreStack::is_ignored(&chain, &root.join(entry), is_dir)
    }

    #[test]
    fn plain_patterns_match_at_any_depth_and_anchor_with_a_slash() {
        let root = fixture("plain", "*.log\n/build\n/out/\n", &[]);
        assert!(ignored(&root, "a.log", false));
        assert!(ignored(&root, "src/deep/x.log", false));
        assert!(!ignored(&root, "a.log.bak", false));
        // `/build` 只匹配规则文件所在目录下的 build，更深层的不管
        assert!(ignored(&root, "build", true));
        assert!(!ignored(&root, "sub/build", true));
        let _ = std::fs::remove_dir_all(&root);
        // 不带斜杠的 `build` 匹配任意层；目录规则不作用于同名文件；文件规则在更深层的目录里照样生效
        let root = fixture("any", "build\n/out/\nnotes.md\n", &[]);
        assert!(ignored(&root, "sub/build", true));
        assert!(ignored(&root, "out", true));
        assert!(!ignored(&root, "out", false), "`/out/` 只匹配目录");
        assert!(ignored(&root, "notes.md", false));
        assert!(ignored(&root, "docs/notes.md", false));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn double_star_and_question_and_classes() {
        let root = fixture("stars", "**/temp?\nlogs/**\na/**/b\n*.[oa]\n[!a-c]x\n", &[]);
        assert!(ignored(&root, "temp1", false));
        assert!(ignored(&root, "k/t/tempZ", false));
        assert!(!ignored(&root, "temp12", false));
        assert!(ignored(&root, "logs/a.txt", false));
        assert!(ignored(&root, "logs/deep/a.txt", false));
        assert!(!ignored(&root, "logs", true), "`logs/**` 不含 logs 自己");
        assert!(ignored(&root, "a/b", false));
        assert!(ignored(&root, "a/x/b", false));
        assert!(ignored(&root, "a/x/y/b", false));
        assert!(!ignored(&root, "x/a/b", false));
        assert!(ignored(&root, "z.o", false));
        assert!(ignored(&root, "p/q.a", false));
        assert!(ignored(&root, "dx", false));
        assert!(!ignored(&root, "ax", false));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn negation_comments_spaces_and_crlf() {
        let root = fixture(
            "negation",
            "# 注释\r\n*.log   \r\n!important.log\r\n spaced.md\r\n\\#hash\r\n",
            &[],
        );
        assert!(ignored(&root, "x.log", false));
        assert!(
            !ignored(&root, "important.log", false),
            "后面的放行覆盖前面的忽略"
        );
        assert!(!ignored(&root, "src/important.log", false));
        // 尾部空格被忽略，行首空格是模式的一部分
        assert!(!ignored(&root, "spaced.md", false));
        assert!(ignored(&root, " spaced.md", false));
        assert!(ignored(&root, "#hash", false));
        let _ = std::fs::remove_dir_all(&root);
        // 只有注释与空行的文件没有规则
        assert!(parse("# c\n\n  \n").is_empty());
        assert!(compile_line("!").is_none());
        assert!(compile_line("/").is_none());
    }

    #[test]
    fn nested_stacks_override_outer_ones_in_order() {
        let root = fixture(
            "nested",
            "*.log\n!keep.log\nbuild/\n",
            &[
                "src/",
                "src/.gitignore",
                "a.log",
                "keep.log",
                "src/a.log",
                "src/keep.log",
            ],
        );
        std::fs::write(root.join("src/.gitignore"), "!a.log\n*.tmp\n").unwrap();
        let outer = IgnoreStack::chain_under(&[], &root).unwrap();
        let inner = IgnoreStack::chain_under(&outer, &root.join("src")).unwrap();
        assert_eq!(outer.len(), 1);
        assert_eq!(inner.len(), 2);
        // 外层忽略 a.log、放行 keep.log；内层把 a.log 重新放行
        assert!(IgnoreStack::is_ignored(&outer, &root.join("a.log"), false));
        assert!(!IgnoreStack::is_ignored(
            &outer,
            &root.join("keep.log"),
            false
        ));
        assert!(!IgnoreStack::is_ignored(
            &inner,
            &root.join("src/a.log"),
            false
        ));
        assert!(!IgnoreStack::is_ignored(
            &inner,
            &root.join("src/keep.log"),
            false
        ));
        assert!(IgnoreStack::is_ignored(
            &inner,
            &root.join("src/x.tmp"),
            false
        ));
        assert!(!IgnoreStack::is_ignored(
            &inner,
            &root.join("src/main.rs"),
            false
        ));
        // 内层规则不管外层路径（外层的规则对它照常生效）；外层的目录规则在更深层照样生效
        assert!(!IgnoreStack::is_ignored(&inner, &root.join("x.tmp"), false));
        assert!(IgnoreStack::is_ignored(&inner, &root.join("a.log"), false));
        assert!(IgnoreStack::is_ignored(
            &inner,
            &root.join("src/pkg/build"),
            true
        ));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn glob_translation_is_literal_about_regex_metacharacters() {
        assert_eq!(glob_to_regex("a+b(c).d"), regex::escape("a+b(c).d"));
        assert_eq!(glob_to_regex("*.log"), "[^/]*\\.log");
        assert_eq!(glob_to_regex("**/foo"), "(?:[^/]+/)*foo");
        assert_eq!(glob_to_regex("foo/**"), "foo/.*");
        assert_eq!(glob_to_regex("a/**/b"), "a/(?:[^/]+/)*b");
        assert_eq!(glob_to_regex("a/**/**/b"), "a/(?:[^/]+/)*(?:[^/]+/)*b");
        assert_eq!(glob_to_regex("**"), ".*");
        // 没有配对括号的 `[` 是字面量
        assert_eq!(glob_to_regex("a[b"), "a\\[b");
        // `**.log` 里的连续星号只是普通星号
        assert_eq!(glob_to_regex("**.log"), "[^/]*[^/]*\\.log");
    }

    /// 字符类里的连字符：夹在成员之间的 `-` 是范围（`[a-c]` 必须命中 b），首尾的 `-` 与转义的
    /// `\-` 都是字面量；`[!a-c]` 取反时，范围里的 b 不应命中。
    #[test]
    fn char_class_ranges_and_literal_hyphens() {
        let root = fixture("ranges", "[a-c]x\n", &["ax", "bx", "dx"]);
        assert!(ignored(&root, "ax", false));
        assert!(ignored(&root, "bx", false), "范围连字符不应被转义成字面量");
        assert!(!ignored(&root, "dx", false));
        let _ = std::fs::remove_dir_all(&root);

        let root = fixture("negrange", "[!a-c]x\n", &["ax", "bx", "dx"]);
        assert!(ignored(&root, "dx", false));
        assert!(!ignored(&root, "ax", false), "取反类里范围覆盖的字符不命中");
        assert!(!ignored(&root, "bx", false));
        let _ = std::fs::remove_dir_all(&root);

        // 首尾的 `-` 是字面量：`[x-]` 只匹配 x 和 -，不是「x 到 ASCII 末尾」的范围
        let root = fixture("edge", "[x-]z\n", &["xz", "-z", "yz"]);
        assert!(ignored(&root, "xz", false));
        assert!(ignored(&root, "-z", false));
        assert!(!ignored(&root, "yz", false));
        let _ = std::fs::remove_dir_all(&root);

        // 转义的 `\-` 只是字面量，不搭起范围：`[\-a]` 不命中 a 与 - 之间的字符
        let root = fixture("escaped", "[\\-a]z\n", &["az", "-z", "bz"]);
        assert!(ignored(&root, "az", false));
        assert!(ignored(&root, "-z", false));
        assert!(!ignored(&root, "bz", false), "转义连字符不能构成范围");
        let _ = std::fs::remove_dir_all(&root);
        assert_eq!(glob_to_regex("[a-c]"), "[a-c]");
        assert_eq!(glob_to_regex("[\\-]"), "[\\-]");
        assert_eq!(glob_to_regex("[x-]"), "[x\\-]");
    }

    /// 只有行首的 `#` 是注释；前面带空格的 `#`（以及含空格前缀的模式）是字面模式。
    #[test]
    fn hash_is_comment_only_at_line_start() {
        let root = fixture("hash", " #note.md\n\t#tab.md\n#gone.md\n", &[]);
        assert!(
            ignored(&root, " #note.md", false),
            "空格前缀的 `#` 行是模式，不是注释"
        );
        assert!(ignored(&root, "\t#tab.md", false));
        assert!(
            !ignored(&root, "#gone.md", false),
            "注释行不产生规则：文件 #gone.md 不该被命中"
        );
        assert!(parse("# c\n\n").is_empty());
        assert!(!parse(" # c").is_empty(), "空格前缀的 # 行是模式");
        assert!(!parse("  # c").is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 规则文件的读取门槛：不存在 → `Ok(None)`；超过字节上限 / 非 UTF-8 → `Err`（上抛记入跳过
    /// 明细，不静默吞掉）；规则条数封顶；只读非链接的普通文件。
    #[test]
    fn rule_file_load_limits_and_errors() {
        let base = std::env::temp_dir().join(format!("ziedit-si-load-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();

        // 不存在：不是错误
        let empty = base.join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        assert!(matches!(IgnoreStack::load(&empty), Ok(None)));

        // 目录不是普通文件
        let with_dir = base.join("as-dir");
        std::fs::create_dir_all(with_dir.join(".gitignore")).unwrap();
        assert!(matches!(IgnoreStack::load(&with_dir), Ok(None)));

        // 超过字节上限：明确报错
        let big = base.join("too-big");
        std::fs::create_dir_all(&big).unwrap();
        let line = "a-very-long-literal-name-that-is-not-special-0123456789.txt\n";
        let body = line.repeat(IgnoreStack::MAX_BYTES as usize / line.len() + 2);
        std::fs::write(big.join(".gitignore"), &body).unwrap();
        let Err(err) = IgnoreStack::load(&big) else {
            panic!("超过字节上限应报错");
        };
        assert!(err.contains("byte limit"), "{err}");

        // 非 UTF-8：明确报错
        let binary = base.join("not-utf8");
        std::fs::create_dir_all(&binary).unwrap();
        std::fs::write(binary.join(".gitignore"), [0xff, 0xfe, 0x2a]).unwrap();
        let Err(err) = IgnoreStack::load(&binary) else {
            panic!("非 UTF-8 应报错");
        };
        assert!(err.contains("UTF-8"), "{err}");

        // 恰好等于字节上限的规则文件照常生效
        let exact = base.join("exact-size");
        std::fs::create_dir_all(&exact).unwrap();
        let unit = "x.txt\n";
        let mut body = unit.repeat(IgnoreStack::MAX_BYTES as usize / unit.len());
        while body.len() < IgnoreStack::MAX_BYTES as usize {
            body.push_str(unit);
        }
        body.truncate(IgnoreStack::MAX_BYTES as usize);
        std::fs::write(exact.join(".gitignore"), &body).unwrap();
        assert!(
            matches!(IgnoreStack::load(&exact), Ok(Some(_))),
            "等于上限的规则文件不应被拒"
        );

        // 规则条数封顶：多出的规则不编译，也不匹配路径
        let many = base.join("too-many-rules");
        std::fs::create_dir_all(&many).unwrap();
        let text: String = (0..IgnoreStack::MAX_RULES + 1)
            .map(|i| format!("rule{i}.txt\n"))
            .collect();
        std::fs::write(many.join(".gitignore"), &text).unwrap();
        let stack = IgnoreStack::load(&many).unwrap().unwrap();
        assert_eq!(stack.rules.len(), IgnoreStack::MAX_RULES);
        assert!(
            !stack
                .decision(&many.join("late.txt"), false)
                .unwrap_or(false)
        );
        assert!(stack.decision(&many.join("rule0.txt"), false) == Some(true));
        // 丢弃的规则是路径排序意义之外的额外条目：计数如实体现在规则条数上
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 只读非链接普通文件的判定写成纯函数，全部分支在任何平台都可测
    #[test]
    fn plain_file_gate_rejects_links_and_special_files() {
        use super::plain_file;
        assert!(plain_file(false, false, true), "普通文件");
        assert!(
            !plain_file(true, false, true),
            "符号链接（symlink_metadata 下 is_file 为 false 的链接本体也走不到这里）"
        );
        assert!(!plain_file(true, false, false), "链接");
        assert!(!plain_file(false, true, false), "目录");
        assert!(!plain_file(false, false, false), "FIFO / 设备等其它形态");
    }

    /// Unix 上再用真实文件形态核验门槛：指向外面的符号链接不跟随，FIFO 不打开
    #[cfg(unix)]
    #[test]
    fn rule_file_load_skips_symlinks_and_fifos() {
        let base = std::env::temp_dir().join(format!("ziedit-si-unix-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();

        let linked = base.join("linked");
        std::fs::create_dir_all(&linked).unwrap();
        std::fs::write(base.join("real-rules"), "*.log\n").unwrap();
        std::os::unix::fs::symlink(base.join("real-rules"), linked.join(".gitignore")).unwrap();
        assert!(
            matches!(IgnoreStack::load(&linked), Ok(None)),
            "指向外部的规则文件符号链接不跟随"
        );

        let fifo = base.join("fifo");
        std::fs::create_dir_all(&fifo).unwrap();
        let status = std::process::Command::new("mkfifo")
            .arg(fifo.join(".gitignore"))
            .status()
            .unwrap();
        assert!(status.success());
        assert!(
            matches!(IgnoreStack::load(&fifo), Ok(None)),
            "FIFO 不打开（打开会阻塞搜索）"
        );
        let _ = std::fs::remove_dir_all(&base);
    }
}
