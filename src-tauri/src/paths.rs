// paths —— 应用目录裁决（ADR 014：开发态配置隔离）
// dev（debug 构建）与安装版共用标识 dev.ziedit.app：若不隔离，`npm run tauri dev` 的
// 会话/最近打开/收藏/设置/恢复快照会写进真实配置目录，安装版启动即恢复开发残留
// （实测：安装首启直接恢复了开发时打开的标签组与目录跟随树根）。
// debug 构成的配置目录一律加 `-dev` 后缀；release 原样（用户真实数据不动）。
// 日志目录不隔离：日志不参与启动恢复，开发版和安装版共用默认日志目录。
use std::path::PathBuf;
use tauri::Manager;

/// IPC 路径不得指向 Windows 设备名，也不得绕过常规路径解析。
/// 除 `\\.\` / `\\?\` 设备命名空间前缀外，末段主文件名为 DOS 保留设备名
/// （CON / PRN / AUX / NUL / COM1–COM9 / LPT1–LPT9，大小写不敏感，含带扩展名形态
/// 如 `NUL.txt`、`NUL.tar.gz`、`NUL.txt:$DATA`）同样拒绝：Win32 把这些名字解析为设备而
/// 非磁盘文件，`Path::exists()` 对它们恒为真，存在性过滤挡不住。
///
/// 设备名一节只在 Windows 上生效：macOS / Linux 上 `aux.rs`、`con.py`、`nul.txt` 是普通
/// 且常见的文件名，不设平台门槛会把它们一律拒之门外（设备命名空间前缀一节各平台照旧拒绝）。
pub fn reject_device_path(path: &str) -> Result<(), crate::error::ZiEditError> {
    let normalized = path.replace('/', "\\");
    if normalized.starts_with(r"\\.\") || normalized.starts_with(r"\\?\") {
        return Err(crate::error::ZiEditError::Msg(
            "Device paths are not allowed".into(),
        ));
    }
    if normalized
        .rsplit('\\')
        .find(|s| !s.is_empty())
        .is_some_and(|segment| final_segment_is_device(segment, cfg!(windows)))
    {
        return Err(crate::error::ZiEditError::Msg(
            "Device paths are not allowed".into(),
        ));
    }
    Ok(())
}

/// 末段是否落到 Win32 保留设备上：`win32` 为假（macOS / Linux）时不判——判决对象在那里是普通文件名。
fn final_segment_is_device(segment: &str, win32: bool) -> bool {
    win32 && is_dos_device_name(segment)
}

/// DOS 保留设备名判决（纯函数，单测覆盖）：取首个 `.` / `:` 之前的主文件名（Win32 口径：
/// `NUL.tar.gz` 等价于 NUL，`NUL.txt:$DATA` 是 NUL 的数据流），尾随空格与点按 Win32
/// 规则剥去（`"NUL. "`、`"NUL "` 均落到 NUL）。盘符相对写法（`C:CON`、`c:nul.txt`）Win32
/// 解析到该盘当前目录下的同名对象，判决对象是冒号之后的部分；上标数字（`COM¹`、`LPT³`）
/// 与普通数字同等保留。
fn is_dos_device_name(segment: &str) -> bool {
    let name = match segment.as_bytes() {
        [drive, b':', rest @ ..] if drive.is_ascii_alphabetic() && !rest.is_empty() => {
            &segment[2..]
        }
        _ => segment,
    };
    let stem: String = name
        .trim_end_matches([' ', '.'])
        .chars()
        .take_while(|c| *c != '.' && *c != ':')
        .map(|c| match c {
            '\u{00B9}' => '1',
            '\u{00B2}' => '2',
            '\u{00B3}' => '3',
            other => other.to_ascii_lowercase(),
        })
        .collect();
    if matches!(stem.as_str(), "con" | "prn" | "aux" | "nul") {
        return true;
    }
    matches!(
        stem.as_bytes(),
        [b'c', b'o', b'm', b'1'..=b'9'] | [b'l', b'p', b't', b'1'..=b'9']
    )
}

/// 仅剥离 Windows `std::fs::canonicalize` 产出的本地盘符 verbatim 前缀（`\\?\C:\...` → `C:\...`）；
/// 绝不剥离 `\\?\UNC\...`、`\\?\GLOBALROOT\...` 或 `\\.\...`，让它们继续被设备路径/UNC 规则拦截。
pub(crate) fn strip_windows_verbatim_drive(path: &str) -> &str {
    if let Some(rest) = path.strip_prefix(r"\\?\") {
        let bytes = rest.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && bytes[2] == b'\\'
        {
            return rest;
        }
    }
    path
}

fn is_unc_path(path: &str) -> bool {
    let trimmed = path.trim();
    // get(..8) 而非 [..8] 切片：byte 8 可能落在多字节字符中间（如末段 `123456😀.pdf`），
    // 字节切片会 panic（release 配置 panic=abort 直接杀进程）。get 返回 None 时前缀
    // 必然不等（`\\?\UNC\` 全 ASCII，若真匹配则 byte 8 一定是字符边界），语义不变。
    if trimmed
        .get(..8)
        .is_some_and(|head| head.eq_ignore_ascii_case(r"\\?\UNC\"))
    {
        return true;
    }
    if trimmed.starts_with(r"\\?\") || trimmed.starts_with(r"\\.\") {
        return false;
    }
    trimmed.starts_with(r"\\") || trimmed.starts_with("//")
}

pub fn validate_viewer_path(path: &str) -> Result<(), crate::error::ZiEditError> {
    reject_device_path(path)?;
    if is_unc_path(path) {
        return Err(crate::error::ZiEditError::Msg(
            "Network UNC paths cannot be opened with the system viewer".into(),
        ));
    }
    reject_viewer_extension(path)?;
    // 符号链接按链接名可以通过 pdf 检查，真正打开的是目标。能解析时再查目标。
    if let Ok(canon) = std::fs::canonicalize(path) {
        let canon_lossy = canon.to_string_lossy();
        let target = strip_windows_verbatim_drive(&canon_lossy);
        reject_device_path(target)?;
        if is_unc_path(target) {
            return Err(crate::error::ZiEditError::Msg(
                "Network UNC paths cannot be opened with the system viewer".into(),
            ));
        }
        reject_viewer_extension(target)?;
    }
    Ok(())
}

/// 系统默认程序打开前的严格裁决：必须可规范化落盘、必须是普通文件（拒绝目录与悬空链接），
/// 且规范化后的真实目标再次通过设备路径 / UNC / 危险扩展名三重拦截，返回可直接交给 opener 的规范路径。
pub fn resolve_viewer_path(path: &str) -> Result<PathBuf, crate::error::ZiEditError> {
    validate_viewer_path(path)?;
    let canon = std::fs::canonicalize(path).map_err(|e| {
        crate::error::ZiEditError::Msg(format!("Viewer target cannot be resolved: {e}"))
    })?;
    if !canon.is_file() {
        return Err(crate::error::ZiEditError::Msg(
            "Only existing regular files can be opened with the system viewer".into(),
        ));
    }
    let canon_lossy = canon.to_string_lossy();
    let clean = strip_windows_verbatim_drive(&canon_lossy);
    reject_device_path(clean)?;
    if is_unc_path(clean) {
        return Err(crate::error::ZiEditError::Msg(
            "Network UNC paths cannot be opened with the system viewer".into(),
        ));
    }
    reject_viewer_extension(clean)?;
    Ok(PathBuf::from(clean))
}

fn reject_viewer_extension(path: &str) -> Result<(), crate::error::ZiEditError> {
    let extension = std::path::Path::new(path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(
        extension.as_str(),
        "" | "exe"
            | "bat"
            | "cmd"
            | "ps1"
            | "psm1"
            | "psd1"
            | "msi"
            | "msp"
            | "scr"
            | "vbs"
            | "vbe"
            | "js"
            | "jse"
            | "lnk"
            | "com"
            | "pif"
            | "hta"
            | "wsf"
            | "wsh"
            | "cpl"
            | "msc"
            | "reg"
            | "url"
            | "appref-ms"
            | "application"
            | "settingcontent-ms"
            | "search-ms"
            | "library-ms"
            | "scf"
            | "desktop"
            | "command"
            | "py"
            | "sh"
            // 应用包 / 安装器 / 跨平台脚本：经系统默认程序打开即执行（.app 起 bundle、.jar 起入口、
            // .terminal 起终端命令、.inetloc / .webloc 为快捷方式），与 .exe / .sh 同类拦截
            | "app"
            | "jar"
            | "run"
            | "appimage"
            | "deb"
            | "rpm"
            | "pkg"
            | "dmg"
            | "msix"
            | "appx"
            | "appinstaller"
            | "xbap"
            | "bash"
            | "zsh"
            | "ksh"
            | "fish"
            | "pl"
            | "rb"
            | "php"
            | "lua"
            | "pyzw"
            | "sct"
            | "ws"
            | "wsc"
            // 系统仍会直接执行或安装的其余类型（Windows 更新包 / 诊断包 / 计划任务 / 加载项 /
            // macOS 配置描述文件与包 / Linux 安装引用），与上面的安装器、脚本同类
            | "msu"
            | "diagcab"
            | "jnlp"
            | "ahk"
            | "au3"
            | "rbw"
            | "pyz"
            | "psc1"
            | "job"
            | "ops"
            | "xll"
            | "xlam"
            | "accde"
            | "msixbundle"
            | "appxbundle"
            | "searchconnector-ms"
            | "vsto"
            | "mpkg"
            | "mobileconfig"
            | "fileloc"
            | "vncloc"
            | "flatpakref"
            | "snap"
            | "ps2"
            | "shs"
            | "shb"
            | "scpt"
            | "terminal"
            | "inetloc"
            | "webloc"
            | "workflow"
            // 宏文档 / 磁盘镜像 / 编译帮助 / 脚本模块 / macOS 自动化（双击或系统默认打开即可执行或挂卷）
            | "chm"
            | "iso"
            | "img"
            | "vhd"
            | "vhdx"
            | "docm"
            | "xlsm"
            | "pptm"
            | "dotm"
            | "xltm"
            | "potm"
            | "ppam"
            | "iqy"
            | "slk"
            | "inf"
            | "mht"
            | "mhtml"
            | "pyw"
            | "mjs"
            | "cjs"
            | "applescript"
            | "scptd"
            | "action"
    ) {
        return Err(crate::error::ZiEditError::Msg(
            "Executable or extensionless files cannot be opened with the system viewer".into(),
        ));
    }
    Ok(())
}

/// 配置目录后缀（纯函数便于单测）：debug → `<dir>-dev`；release → 原样
pub fn with_profile(path: PathBuf) -> PathBuf {
    #[cfg(debug_assertions)]
    {
        let mut s = path.into_os_string();
        s.push("-dev");
        PathBuf::from(s)
    }
    #[cfg(not(debug_assertions))]
    {
        path
    }
}

/// 解析受控门禁隔离配置目录：优先读 `ZIEDIT_GATE_CONFIG_DIR`，兼容旧键 `ZIEDIT_GATE_CONFIG_ROOT`；
/// 非空时必须为合法非设备绝对路径，拒绝相对路径与设备路径。
fn resolve_gate_config_dir(
    primary: Option<&str>,
    legacy: Option<&str>,
) -> Result<Option<PathBuf>, crate::error::ZiEditError> {
    let raw = primary
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| legacy.map(str::trim).filter(|s| !s.is_empty()));
    let Some(trimmed) = raw else {
        return Ok(None);
    };
    reject_device_path(trimmed)?;
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err(crate::error::ZiEditError::Msg(
            "Gate config directory must be an absolute path".into(),
        ));
    }
    Ok(Some(path))
}

/// 应用配置目录（会话/设置/最近/恢复快照/备份的唯一根）
pub fn config_dir(app: &tauri::AppHandle) -> Result<PathBuf, crate::error::ZiEditError> {
    let primary = std::env::var("ZIEDIT_GATE_CONFIG_DIR").ok();
    let legacy = std::env::var("ZIEDIT_GATE_CONFIG_ROOT").ok();
    if let Some(dir) = resolve_gate_config_dir(primary.as_deref(), legacy.as_deref())? {
        crate::zasset::set_own_config_dir(dir.clone());
        return Ok(dir);
    }
    let dir =
        app.path().app_config_dir().map(with_profile).map_err(|e| {
            crate::error::ZiEditError::Msg(format!("Cannot get config directory: {e}"))
        })?;
    crate::zasset::set_own_config_dir(dir.clone());
    Ok(dir)
}

/// 自定义存储目录（恢复快照 / 历史备份，ADR 012 v2）裁决：目录可以指向任意普通文件夹，但 MUST NOT
/// 落到盘符根 / 根目录 / UNC 共享根、操作系统核心系统目录（及其子目录）、设备路径或普通文件上——
/// 这些位置一旦执行「一键清空」就是数据灾难。
/// 错误哨兵（前端 i18n 据此本地化，不向用户透出英文）：`DIR_FORBIDDEN_ROOT`（根目录 / 相对路径）、
/// `DIR_FORBIDDEN_SYSTEM`（系统目录）、`DIR_NOT_DIRECTORY`（普通文件）。
/// 已存在的路径先 `canonicalize` 再判一次（符号链接 / 重解析点指进系统目录同样拒绝）；尚不存在的
/// 路径按最近存在的祖先裁决。返回裁决后的路径：已存在即规范路径，否则为规范祖先 + 余下各段。
pub fn validate_storage_dir(path: &str) -> Result<PathBuf, crate::error::ZiEditError> {
    resolve_dir_path(path, &storage_dir_policy())
}

/// 用户文档目录（Markdown 导出目标的父目录、导出时读取本地图片的文档根）裁决：设备路径、相对路径、
/// 根目录与核心系统目录的判决同 `validate_storage_dir`，差别在黑名单的口径——这类目录不会被「一键
/// 清空」，所以临时目录放行（类 Unix 的 `/tmp`、`/var/tmp`），「其下是各用户目录」的精确禁项
/// （`C:\Users`、`/home`）不再成立，只保留超级用户的家目录 `/root`。错误哨兵相同。
pub fn validate_document_dir(path: &str) -> Result<PathBuf, crate::error::ZiEditError> {
    resolve_dir_path(path, &document_dir_policy())
}

/// 校验拆分/生成文件名前缀：仅允许纯文件名字符，严禁包含路径分隔符、上级目录引用、
/// 控制字符、非法文件名字符或 Windows DOS 保留设备名。
pub fn validate_pure_filename_stem(prefix: &str) -> Result<String, crate::error::ZiEditError> {
    let trimmed = prefix.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return Err(crate::error::ZiEditError::coded(
            "INVALID_FILENAME_PREFIX",
            "Prefix must be a non-empty plain filename stem",
        ));
    }
    if trimmed.ends_with('.') || trimmed.ends_with(' ') {
        return Err(crate::error::ZiEditError::coded(
            "INVALID_FILENAME_PREFIX",
            "Prefix cannot end with a dot or space",
        ));
    }
    if trimmed.chars().any(|c| {
        c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
    }) {
        return Err(crate::error::ZiEditError::coded(
            "INVALID_FILENAME_PREFIX",
            "Prefix contains forbidden path or filename characters",
        ));
    }
    if is_dos_device_name(trimmed) {
        return Err(crate::error::ZiEditError::coded(
            "INVALID_FILENAME_PREFIX",
            "Prefix cannot be a reserved device name",
        ));
    }
    Ok(trimmed.to_string())
}

/// 统一用户输出目标路径守卫（用于导出、规范化另存、编码转换另存、CSV 导出与大文件提取/拆分/合并）：
/// 1. 拒绝设备路径、相对路径、指向已有目录或操作系统核心禁区目录；
/// 2. 目标文件已存在且为符号链接时，除非显式允许，否则拒绝穿透覆盖；
/// 3. 校验父目录满足 `validate_document_dir` 规则，返回规范化父目录 + 末段文件名。
pub fn validate_user_output_target(
    target: &std::path::Path,
    allow_symlink_target: bool,
) -> Result<PathBuf, crate::error::ZiEditError> {
    use crate::error::ZiEditError;
    let raw = target.to_string_lossy();
    reject_device_path(&raw)?;
    if !target.is_absolute() {
        return Err(ZiEditError::coded(
            "SYSTEM_PATH_FORBIDDEN",
            "Output path must be absolute",
        ));
    }
    let file_name = target.file_name().ok_or_else(|| {
        ZiEditError::coded(
            "SYSTEM_PATH_FORBIDDEN",
            "Output path must include a file name",
        )
    })?;
    let parent = target.parent().ok_or_else(|| {
        ZiEditError::coded(
            "SYSTEM_PATH_FORBIDDEN",
            "Output path has no parent directory",
        )
    })?;
    let canonical_parent =
        validate_document_dir(&parent.to_string_lossy()).map_err(|err| {
            match err.to_string().as_str() {
                s if s.starts_with("DIR_FORBIDDEN_SYSTEM")
                    || s.starts_with("DIR_FORBIDDEN_ROOT") =>
                {
                    ZiEditError::coded("SYSTEM_PATH_FORBIDDEN", s)
                }
                _ => err,
            }
        })?;
    let resolved_target = canonical_parent.join(file_name);
    if let Ok(meta) = std::fs::symlink_metadata(&resolved_target) {
        if meta.file_type().is_symlink() {
            if !allow_symlink_target {
                return Err(ZiEditError::coded(
                    "SYMLINK_TARGET_REJECTED",
                    "Refusing to overwrite symlink output target",
                ));
            }
            if let Ok(real_target) = std::fs::canonicalize(&resolved_target)
                && let Some(real_parent) = real_target.parent()
            {
                // Windows 的 canonicalize 带 `\\?\` 扩展前缀，直接交给 validate_document_dir 会被设备路径规则拒掉——
                // 合法链接目标在 Windows 上永远过不了这一关；按展示口径剥掉前缀再校验
                validate_document_dir(&display_path(real_parent)).map_err(|_| {
                    ZiEditError::coded(
                        "SYSTEM_PATH_FORBIDDEN",
                        "Symlink target resolves into a forbidden system directory",
                    )
                })?;
            }
        } else if meta.is_dir() {
            return Err(ZiEditError::coded(
                "DIR_NOT_DIRECTORY",
                "Output target points to an existing directory",
            ));
        }
    }
    Ok(PathBuf::from(strip_windows_verbatim_drive(
        &resolved_target.to_string_lossy(),
    )))
}

/// 符号链接解析：若目标是已存在文件，返回其规范化路径。
/// 目录裁决的共同流程：设备路径 → 相对路径 → 从末尾逐段回退到第一个存在的祖先（这一步交给文件系统判定，
/// 所以符号链接 / 重解析点与跟在它后面的 `..` 都按真实语义解析）→ 把回退掉的尾段拼回去（尚不存在的那一段
/// 里 `..` 与 `.` 按词法折叠）→ 按策略裁决。返回裁决后的路径：已存在即规范路径，否则为规范祖先 + 余下各段；
/// 调用方之后的读写都应以它为准。
fn resolve_dir_path(path: &str, policy: &DirPolicy) -> Result<PathBuf, crate::error::ZiEditError> {
    use crate::error::ZiEditError;
    let trimmed = path.trim();
    reject_device_path(trimmed)?;
    let given = std::path::Path::new(trimmed);
    if !given.is_absolute() {
        return Err(ZiEditError::Msg("DIR_FORBIDDEN_ROOT:relative".into()));
    }
    use std::path::Component;
    // UNC 共享根（\\server\share）本身就是禁项，不交给文件系统判定：探测它的结果随网络状态变
    // （共享不存在是「找不到」，主机不可达是别的 OS 错误），裁决不能因此在外层错误与禁项哨兵之间摆动。
    let mut components = given.components();
    if matches!(components.next(), Some(Component::Prefix(_)))
        && !components.any(|c| matches!(c, Component::Normal(_)))
    {
        return Err(ZiEditError::Msg("DIR_FORBIDDEN_ROOT".into()));
    }
    let mut ancestor = given.to_path_buf();
    let mut trailing: Vec<std::ffi::OsString> = Vec::new();
    loop {
        match std::fs::symlink_metadata(&ancestor) {
            Ok(_) => break,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // 末段尚不存在：记下它，继续向上一段找
                let mut parts = ancestor.components();
                let last = parts
                    .next_back()
                    .ok_or_else(|| ZiEditError::Msg("DIR_FORBIDDEN_ROOT".into()))?;
                match last {
                    // 一路回退到盘符根 / UNC 共享根 / 根目录都还不存在：按根目录拒绝
                    Component::RootDir | Component::Prefix(_) => {
                        return Err(ZiEditError::Msg("DIR_FORBIDDEN_ROOT".into()));
                    }
                    Component::ParentDir => trailing.push("..".into()),
                    Component::CurDir => {}
                    Component::Normal(name) => trailing.push(name.to_os_string()),
                }
                ancestor = parts.as_path().to_path_buf();
            }
            // 普通文件的子路径：Unix 返回 ENOTDIR，按「不是目录」裁决而非透出裸 OS 错误
            Err(e) if e.kind() == std::io::ErrorKind::NotADirectory => {
                return Err(ZiEditError::Msg("DIR_NOT_DIRECTORY".into()));
            }
            Err(e) => return Err(e.into()),
        }
    }
    let canonical_ancestor = std::fs::canonicalize(&ancestor)?;
    if !canonical_ancestor.is_dir() {
        return Err(ZiEditError::Msg("DIR_NOT_DIRECTORY".into()));
    }
    let mut resolved = canonical_ancestor;
    for segment in trailing.iter().rev() {
        if segment.as_os_str() == ".." {
            // 尾段里的 `..` 回到上一级；已到根还再往上，按根目录拒绝
            if !resolved.pop() {
                return Err(ZiEditError::Msg("DIR_FORBIDDEN_ROOT".into()));
            }
        } else {
            resolved.push(segment);
        }
    }
    // 精确禁项只禁目录自身；拼回不存在的尾段后再判，避免误拒其直接子目录。
    reject_forbidden_dir(policy, &resolved)?;
    Ok(resolved)
}

/// 对外展示的路径：Windows `canonicalize` 产出的 `\\?\` 扩展前缀对前端是陌生拼写，
/// 剥掉后与用户/会话里的普通绝对路径一致（UNC 卷还原为 `\\server\share`）。
/// 所有面向界面/会话展示的规范路径（恢复统计、目录监听、存储目录）共用。
pub(crate) fn display_path(path: &std::path::Path) -> String {
    #[cfg(windows)]
    if let Some(text) = path.to_str() {
        if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{rest}");
        }
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            return rest.to_string();
        }
    }
    path.to_string_lossy().into_owned()
}

/// 词法规范化：折叠 `.` 与 `..`（不触碰文件系统），根之上的 `..` 钳在根。
pub(crate) fn lexical_normalize(path: &std::path::Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// 路径逐段比较（Windows 大小写不敏感）；child 等于 parent 也算落在其中。
pub(crate) fn path_is_within(child: &std::path::Path, parent: &std::path::Path) -> bool {
    fn same(a: &std::ffi::OsStr, b: &std::ffi::OsStr) -> bool {
        if cfg!(windows) {
            a.to_string_lossy()
                .eq_ignore_ascii_case(&b.to_string_lossy())
        } else {
            a == b
        }
    }
    let mut child = child.components();
    let mut parent = parent.components();
    loop {
        match (child.next(), parent.next()) {
            (None, None) => return true,
            (None, Some(_)) => return false,
            (Some(_), None) => return true,
            (Some(a), Some(b)) => {
                if !same(a.as_os_str(), b.as_os_str()) {
                    return false;
                }
            }
        }
    }
}

/// 根目录判决：POSX `/`、Windows 盘符根 `C:\`、UNC 共享根 `\\server\share\`。
pub(crate) fn is_storage_root(path: &std::path::Path) -> bool {
    use std::path::Component;
    let mut components = path.components();
    match (components.next(), components.next()) {
        (Some(Component::RootDir), None) => true,
        (Some(Component::Prefix(_)), Some(Component::RootDir)) => components.next().is_none(),
        _ => false,
    }
}

/// 目录黑名单策略（纯路径判决，不触碰文件系统）。
/// `prefixes`：连带子目录一并拒绝；`exact`：只拒绝目录本身（其下是各用户目录，用户自己的文件夹必须放行）；
/// `allowed`：放行区，落在其中的路径不再按前缀拒绝。
struct DirPolicy {
    prefixes: Vec<PathBuf>,
    allowed: Vec<PathBuf>,
    exact: Vec<PathBuf>,
}

impl DirPolicy {
    /// 拒绝时给出错误哨兵：根目录 → `DIR_FORBIDDEN_ROOT`；命中黑名单 → `DIR_FORBIDDEN_SYSTEM`。
    fn rejection(&self, path: &std::path::Path) -> Option<&'static str> {
        if is_storage_root(path) {
            return Some("DIR_FORBIDDEN_ROOT");
        }
        let within = |dir: &PathBuf| path_is_within(path, dir);
        if self.allowed.iter().any(within) {
            return None;
        }
        if self.prefixes.iter().any(within)
            || self
                .exact
                .iter()
                .any(|dir| path_is_within(path, dir) && path_is_within(dir, path))
        {
            return Some("DIR_FORBIDDEN_SYSTEM");
        }
        None
    }
}

/// 存储目录（恢复快照 / 历史备份）策略：核心系统目录 + 「其下是各用户目录」的精确禁项，无放行区。
fn storage_dir_policy() -> DirPolicy {
    DirPolicy {
        prefixes: forbidden_system_prefixes(),
        allowed: Vec::new(),
        exact: storage_only_forbidden_dirs(),
    }
}

/// 文档目录（导出目标 / 本地图片文档根）策略：核心系统目录 + 超级用户家目录，临时目录放行。
fn document_dir_policy() -> DirPolicy {
    DirPolicy {
        prefixes: forbidden_system_prefixes(),
        allowed: temp_dirs(),
        exact: document_only_forbidden_dirs(),
    }
}

// 系统目录本身也走一次规范路径（Windows 环境变量可能是 8.3 短名或符号链接）
fn canonical_dirs(dirs: Vec<PathBuf>) -> Vec<PathBuf> {
    dirs.iter()
        .map(|p| std::fs::canonicalize(p).unwrap_or_else(|_| p.clone()))
        .collect()
}

/// Windows 系统盘根：环境变量形如 `C:`（盘符相对，非绝对路径），补上分隔符才是盘符根。
fn windows_system_drive() -> Option<PathBuf> {
    std::env::var_os("SystemDrive")
        .map(|drive| PathBuf::from(format!("{}\\", drive.to_string_lossy())))
}

/// macOS 核心系统目录前缀表：放行外接卷挂载根 `/Volumes`（U 盘 / 移动硬盘 / 外置磁盘），
/// 仍严格封禁 `/System`、`/Library`、`/Applications`、`/private/var` 等系统核心目录。
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
const MACOS_FORBIDDEN_SYSTEM_PREFIXES: &[&str] = &[
    "/System",
    "/Library",
    "/Applications",
    "/usr",
    "/bin",
    "/sbin",
    "/etc",
    "/private/etc",
    "/var",
    "/private/var",
    "/cores",
    "/dev",
    "/proc",
];

/// 操作系统核心系统目录（前缀列表，连带子目录一并拒绝）：Windows 取自环境变量，类 Unix 为固定路径。
pub(crate) fn forbidden_system_prefixes() -> Vec<PathBuf> {
    let mut prefixes: Vec<PathBuf> = Vec::new();
    if cfg!(windows) {
        for name in [
            "SystemRoot",
            "WINDIR",
            "ProgramFiles",
            "ProgramFiles(x86)",
            "ProgramW6432",
            "ProgramData",
        ] {
            if let Some(dir) = std::env::var_os(name) {
                prefixes.push(PathBuf::from(dir));
            }
        }
        if let Some(drive) = windows_system_drive() {
            for name in [
                "$Recycle.Bin",
                "System Volume Information",
                "Recovery",
                "Config.Msi",
                "PerfLogs",
                "Boot",
                "Windows.old",
            ] {
                prefixes.push(drive.join(name));
            }
        }
    } else if cfg!(target_os = "macos") {
        prefixes.extend(MACOS_FORBIDDEN_SYSTEM_PREFIXES.iter().map(PathBuf::from));
    } else {
        prefixes.extend(
            [
                "/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/var", "/boot", "/proc",
                "/sys", "/dev", "/run", "/snap", "/opt",
            ]
            .iter()
            .map(PathBuf::from),
        );
    }
    canonical_dirs(prefixes)
}

/// 跨平台纯函数：按 macOS 文档目录策略校验路径（用于验证 `/Volumes` 与用户 `temp_dir` 放行、
/// 核心系统目录如 `/System` 及解析至 `/System` 的软链目标仍被拒绝）。
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn is_macos_volume_allowed(path: &std::path::Path, temp_roots: &[PathBuf]) -> bool {
    let policy = DirPolicy {
        prefixes: MACOS_FORBIDDEN_SYSTEM_PREFIXES
            .iter()
            .map(PathBuf::from)
            .collect(),
        allowed: temp_roots.to_vec(),
        exact: vec![PathBuf::from("/root")],
    };
    policy.rejection(path).is_none()
}

/// 磁盘根或操作系统核心系统目录（含子目录）：不触碰文件系统的纯路径判决，供运行期资产授权等
/// 不落盘的校验复用。
pub(crate) fn is_forbidden_system_dir(path: &std::path::Path) -> bool {
    is_storage_root(path)
        || forbidden_system_prefixes()
            .iter()
            .any(|dir| path_is_within(path, dir))
}

/// 只对存储目录成立的精确禁项：目录自身拒绝，其下是各用户目录，用户自己的文件夹放行。
fn storage_only_forbidden_dirs() -> Vec<PathBuf> {
    let mut exact: Vec<PathBuf> = Vec::new();
    if cfg!(windows) {
        if let Some(drive) = windows_system_drive() {
            exact.push(drive.join("Users"));
        }
    } else if cfg!(target_os = "macos") {
        exact.extend(
            ["/Users", "/root", "/tmp", "/private/tmp"]
                .iter()
                .map(PathBuf::from),
        );
    } else {
        exact.extend(["/home", "/root", "/tmp"].iter().map(PathBuf::from));
    }
    canonical_dirs(exact)
}

/// 只对文档目录成立的精确禁项：超级用户的家目录（其下的文件夹照常放行——以 root 身份登录时那就是用户目录）。
fn document_only_forbidden_dirs() -> Vec<PathBuf> {
    if cfg!(windows) {
        Vec::new()
    } else {
        canonical_dirs(vec![PathBuf::from("/root")])
    }
}

/// 文档目录的放行区：类 Unix 的临时目录（含 `/tmp`、`/var/tmp` 与进程 `std::env::temp_dir()`，
/// 覆盖 macOS 用户临时目录 `/private/var/folders/...`）。裁决时字面形式与规范形式都收进来。
fn temp_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if !cfg!(windows) {
        let mut candidates: Vec<PathBuf> = ["/tmp", "/var/tmp"]
            .into_iter()
            .map(PathBuf::from)
            .collect();
        let env_tmp = std::env::temp_dir();
        if !env_tmp.as_os_str().is_empty() {
            candidates.push(env_tmp);
        }
        for literal in candidates {
            if let Ok(canon) = std::fs::canonicalize(&literal)
                && !dirs.contains(&canon)
            {
                dirs.push(canon);
            }
            if !dirs.contains(&literal) {
                dirs.push(literal);
            }
        }
    }
    dirs
}

fn reject_forbidden_dir(
    policy: &DirPolicy,
    path: &std::path::Path,
) -> Result<(), crate::error::ZiEditError> {
    match policy.rejection(path) {
        Some(sentinel) => Err(crate::error::ZiEditError::Msg(sentinel.into())),
        None => Ok(()),
    }
}

/// 平台无关的测试目录：落在 cargo 的 target 目录下（系统 temp 在 macOS 上位于 /var，会被判为系统目录）。
#[cfg(test)]
pub(crate) fn storage_test_dir(name: &str) -> PathBuf {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join("storage-dir-tests")
        .join(format!("{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[cfg(test)]
mod tests {
    use super::{storage_test_dir, with_profile};
    use std::path::PathBuf;

    #[test]
    fn device_and_executable_paths_are_rejected() {
        for path in [r"\\.\NUL", r"\\?\C:\file.txt", "//?/C:/file.txt", "//./NUL"] {
            assert!(super::reject_device_path(path).is_err());
        }
        for path in [
            "file",
            "file.EXE",
            "file.bat",
            "file.cmd",
            "file.ps1",
            "file.msi",
            "file.scr",
            "file.vbs",
            "file.js",
            "file.lnk",
            "file.settingcontent-ms",
            "file.search-ms",
            "file.library-ms",
            "file.scf",
            "file.desktop",
            "file.command",
            "file.py",
            "file.sh",
            "file.APP",
            "file.jar",
            "file.AppImage",
            "file.terminal",
        ] {
            assert!(super::validate_viewer_path(path).is_err(), "{path}");
        }
        assert!(super::validate_viewer_path("file.pdf").is_ok());
        assert!(super::reject_device_path(r"\\server\share\file.txt").is_ok());
    }

    /// 路径末段主文件名（首个 `.`/`:` 之前；尾随空格与点按 Win32 规则剥去）为 DOS
    /// 保留设备名 CON/PRN/AUX/NUL/COM1–9/LPT1–9（大小写不敏感，含带扩展名形态）一律拒绝，
    /// 与 `\\.\` 前缀同一错误形态；不以设备名为干的名字（CONSOLE、COM10、COM0）不受影响。
    /// 盘符相对写法（`C:CON`）与上标数字（`COM¹`）按 Win32 口径同样落到设备上。
    #[cfg(windows)]
    #[test]
    fn dos_device_names_in_final_segment_are_rejected() {
        for path in [
            "NUL",
            "nul.txt",
            "Con.md",
            "AUX",
            "aux.log",
            "PRN",
            "pRn.xlsx",
            "com1",
            "COM9.csv",
            "LPT1",
            "lpt9.txt",
            "NUL.tar.gz",
            "NUL.",
            "nul ",
            "NUL.txt:$DATA",
            r"C:\tmp\NUL",
            "C:/tmp/aux.log",
            "/dev/nul",
            "nul/",
            "COM1\\",
            "C:CON",
            "c:nul.txt",
            "D:AUX.md",
            "COM\u{00B9}.txt",
            "lpt\u{00B3}",
        ] {
            let err = super::reject_device_path(path)
                .err()
                .unwrap_or_else(|| panic!("{path:?} is a DOS device name and must be rejected"));
            assert_eq!(err.to_string(), "Device paths are not allowed", "{path:?}");
        }
        for path in [
            "file",
            "file.txt",
            "CONSOLE.txt",
            "NULLED.txt",
            "COM10",
            "COM0",
            "LPT10",
            "LPT01",
            "COM",
            "auxiliary.md",
            "nul_report.md",
            "report.lpt1",
            ".nul",
            "C:\\CON\\file.txt",
            "a.md:12",
            "C:notes.txt",
            "COM\u{00B9}0",
        ] {
            assert!(
                super::reject_device_path(path).is_ok(),
                "{path:?} must be allowed"
            );
        }
    }

    /// 设备名判决只在 Windows 上生效：macOS / Linux 上 `nul.txt`、`aux.rs`、`con.py` 是普通文件名，
    /// 打开、建目录、搜索根、命令行启动都走这一个守卫，不设平台门槛会把它们一律拒之门外。
    #[cfg(not(windows))]
    #[test]
    fn dos_device_names_are_ordinary_names_off_windows() {
        for path in [
            "NUL",
            "nul.txt",
            "Con.md",
            "AUX",
            "aux.rs",
            "PRN",
            "com1",
            "LPT1",
            r"C:\tmp\NUL",
            "C:/tmp/aux.log",
            "/dev/nul",
            "C:CON",
        ] {
            assert!(
                super::reject_device_path(path).is_ok(),
                "{path:?} is an ordinary name off Windows and must be allowed"
            );
        }
        // 设备命名空间前缀与平台无关，照旧拒绝
        assert!(super::reject_device_path(r"\\.\NUL").is_err());
        assert!(super::reject_device_path(r"\\?\C:\x").is_err());
    }

    /// 判决的平台开关与 Win32 口径（各平台都跑）：盘符相对写法判决冒号之后的部分，上标数字与普通数字
    /// 同等保留；类 Unix 口径一律不判。
    #[test]
    fn device_name_verdict_follows_the_win32_flag() {
        for name in [
            "NUL",
            "nul.txt",
            "aux.log",
            "COM1",
            "C:CON",
            "c:nul.txt",
            "D:AUX.md",
            "COM\u{00B9}.txt",
            "LPT\u{00B2}",
            "com\u{00B3}",
        ] {
            assert!(
                super::final_segment_is_device(name, true),
                "{name:?} is a Win32 device name"
            );
        }
        for name in [
            "C:notes.txt",
            "COM\u{00B9}0",
            "console",
            "auxiliary.md",
            "nul_report.md",
            "COM10",
        ] {
            assert!(
                !super::final_segment_is_device(name, true),
                "{name:?} is not a device name"
            );
        }
        for name in ["NUL", "nul.txt", "aux.rs", "C:CON", "COM1", "LPT\u{00B3}"] {
            assert!(
                !super::final_segment_is_device(name, false),
                "{name:?} must not be judged off Windows"
            );
        }
    }

    #[test]
    fn debug_profile_suffix() {
        // cargo test 默认 debug 构建：断言 -dev 后缀生效。
        // release 分支被 cfg 编译剔除，无法在同一次运行中断言——属预期（行为由 cfg 保证）。
        #[cfg(debug_assertions)]
        {
            assert_eq!(
                with_profile(PathBuf::from(r"C:\Users\x\AppData\Roaming\dev.ziedit.app")),
                PathBuf::from(r"C:\Users\x\AppData\Roaming\dev.ziedit.app-dev")
            );
        }
    }

    #[test]
    fn storage_dir_rejects_root_relative_and_files() {
        let dir = storage_test_dir("basic");
        assert!(
            super::validate_storage_dir("relative/dir")
                .unwrap_err()
                .to_string()
                .starts_with("DIR_FORBIDDEN_ROOT")
        );
        assert_eq!(
            super::validate_storage_dir(r"\\.\NUL")
                .unwrap_err()
                .to_string(),
            "Device paths are not allowed"
        );
        assert_eq!(
            super::validate_storage_dir(if cfg!(windows) { r"C:\" } else { "/" })
                .unwrap_err()
                .to_string(),
            "DIR_FORBIDDEN_ROOT"
        );
        if cfg!(windows) {
            // UNC 共享根同属根目录
            assert_eq!(
                super::validate_storage_dir(r"\\server\share")
                    .unwrap_err()
                    .to_string(),
                "DIR_FORBIDDEN_ROOT"
            );
        }
        let file = dir.join("notes.txt");
        std::fs::write(&file, b"x").unwrap();
        assert_eq!(
            super::validate_storage_dir(file.to_string_lossy().as_ref())
                .unwrap_err()
                .to_string(),
            "DIR_NOT_DIRECTORY"
        );
        // 普通文件之下的「子目录」同样不是目录
        assert_eq!(
            super::validate_storage_dir(file.join("sub").to_string_lossy().as_ref())
                .unwrap_err()
                .to_string(),
            "DIR_NOT_DIRECTORY"
        );
        // 尚不存在的目录放行：返回规范祖先 + 余下各段，`..` 与 `.` 已折叠
        let target = dir.join("a").join("..").join("b").join(".").join("c");
        let resolved = super::validate_storage_dir(target.to_string_lossy().as_ref()).unwrap();
        let canon_dir = std::fs::canonicalize(&dir).unwrap();
        assert_eq!(resolved, canon_dir.join("b").join("c"));
        // 已存在的目录返回规范路径
        let existing = dir.join("b");
        std::fs::create_dir_all(&existing).unwrap();
        assert_eq!(
            super::validate_storage_dir(existing.to_string_lossy().as_ref()).unwrap(),
            std::fs::canonicalize(&existing).unwrap()
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn storage_dir_allows_new_direct_child_of_exact_match_root() {
        let parent = if cfg!(windows) {
            let drive = std::env::var_os("SystemDrive").expect("SystemDrive must exist");
            PathBuf::from(format!(r"{}\", drive.to_string_lossy())).join("Users")
        } else {
            PathBuf::from("/tmp")
        };
        let name = format!(
            "ziedit-storage-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let target = parent.join(&name);
        assert!(!target.exists(), "测试路径必须尚不存在: {target:?}");
        let resolved = super::validate_storage_dir(target.to_string_lossy().as_ref()).unwrap();
        assert_eq!(resolved, std::fs::canonicalize(parent).unwrap().join(name));
    }

    #[test]
    fn storage_dir_rejects_system_directories() {
        if cfg!(windows) {
            if let Ok(system) = std::env::var("SystemRoot") {
                for path in [
                    system.clone(),
                    format!(r"{system}\System32"),
                    format!(r"{system}\..\Windows\Web"),
                ] {
                    assert_eq!(
                        super::validate_storage_dir(&path).unwrap_err().to_string(),
                        "DIR_FORBIDDEN_SYSTEM",
                        "{path}"
                    );
                }
            }
            if let Ok(drive) = std::env::var("SystemDrive") {
                assert_eq!(
                    super::validate_storage_dir(&format!(r"{drive}\"))
                        .unwrap_err()
                        .to_string(),
                    "DIR_FORBIDDEN_ROOT"
                );
                // Users 目录本身拒绝，其下的用户目录放行
                assert_eq!(
                    super::validate_storage_dir(&format!(r"{drive}\Users"))
                        .unwrap_err()
                        .to_string(),
                    "DIR_FORBIDDEN_SYSTEM"
                );
            }
        } else {
            for path in ["/usr", "/usr/local/share", "/etc/ziedit", "/var/tmp/x"] {
                assert_eq!(
                    super::validate_storage_dir(path).unwrap_err().to_string(),
                    "DIR_FORBIDDEN_SYSTEM",
                    "{path}"
                );
            }
            // 系统目录的词法伪装：`..` 折叠后仍判系统目录
            assert_eq!(
                super::validate_storage_dir("/usr/../etc")
                    .unwrap_err()
                    .to_string(),
                "DIR_FORBIDDEN_SYSTEM"
            );
        }
    }

    #[test]
    fn storage_dir_rejects_symlink_into_system_directory() {
        let dir = storage_test_dir("symlink");
        let system = if cfg!(windows) {
            std::env::var("SystemRoot").ok()
        } else {
            Some("/usr".to_string())
        };
        let Some(system) = system else {
            let _ = std::fs::remove_dir_all(&dir);
            return;
        };
        let link = dir.join("link");
        #[cfg(windows)]
        let created = std::os::windows::fs::symlink_dir(&system, &link).is_ok();
        #[cfg(unix)]
        let created = std::os::unix::fs::symlink(&system, &link).is_ok();
        #[cfg(not(any(windows, unix)))]
        let created = false;
        if created {
            // 链接本身与其下的路径都按解析后的真实目标裁决
            for path in [link.clone(), link.join("sub")] {
                assert_eq!(
                    super::validate_storage_dir(path.to_string_lossy().as_ref())
                        .unwrap_err()
                        .to_string(),
                    "DIR_FORBIDDEN_SYSTEM"
                );
            }
        } else {
            // 无创建符号链接权限（非开发者模式的普通账户）：跳过而不误报
            eprintln!("skip: cannot create symlink in this environment");
        }
        // 只删链接本身，不触碰目标
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 目录策略只看清单（各平台都跑，用类 Unix 字面量构造）：根目录、前缀连带子目录、精确禁项只禁
    /// 目录自身、放行区优先于前缀。
    #[test]
    fn dir_policy_verdicts_follow_its_lists() {
        use super::DirPolicy;
        use std::path::Path;
        let dirs = |list: &[&str]| list.iter().map(PathBuf::from).collect::<Vec<_>>();
        let system = Some("DIR_FORBIDDEN_SYSTEM");
        let storage = DirPolicy {
            prefixes: dirs(&["/usr", "/etc", "/var"]),
            allowed: dirs(&[]),
            exact: dirs(&["/home", "/root", "/tmp"]),
        };
        for (path, verdict) in [
            ("/", Some("DIR_FORBIDDEN_ROOT")),
            ("/usr", system),
            ("/usr/local/share", system),
            ("/etc/ziedit", system),
            ("/var/tmp/x", system),
            ("/tmp", system),
            ("/home", system),
            ("/root", system),
            ("/home/me/docs", None),
            ("/root/Documents", None),
            ("/tmp/out", None),
            ("/opt/notes/out", None),
        ] {
            assert_eq!(
                storage.rejection(Path::new(path)),
                verdict,
                "存储目录：{path}"
            );
        }
        let document = DirPolicy {
            prefixes: dirs(&["/usr", "/bin", "/etc", "/var", "/proc"]),
            allowed: dirs(&["/tmp", "/var/tmp"]),
            exact: dirs(&["/root"]),
        };
        for (path, verdict) in [
            ("/", Some("DIR_FORBIDDEN_ROOT")),
            ("/tmp", None),
            ("/tmp/out", None),
            ("/var/tmp", None),
            ("/var/tmp/out", None),
            ("/var", system),
            ("/var/lib/ziedit", system),
            ("/usr", system),
            ("/bin/ziedit", system),
            ("/etc/ziedit", system),
            ("/proc/1", system),
            ("/root", system),
            ("/root/Documents", None),
            ("/home/me/out", None),
        ] {
            assert_eq!(
                document.rejection(Path::new(path)),
                verdict,
                "文档目录：{path}"
            );
        }
    }

    /// 文档目录的设备路径 / 相对路径 / 根目录 / 普通文件判决与解析规则同存储目录。
    #[test]
    fn document_dir_shares_root_relative_and_file_verdicts() {
        let dir = storage_test_dir("document");
        assert!(
            super::validate_document_dir("relative/dir")
                .unwrap_err()
                .to_string()
                .starts_with("DIR_FORBIDDEN_ROOT")
        );
        assert_eq!(
            super::validate_document_dir(r"\\.\NUL")
                .unwrap_err()
                .to_string(),
            "Device paths are not allowed"
        );
        assert_eq!(
            super::validate_document_dir(if cfg!(windows) { r"C:\" } else { "/" })
                .unwrap_err()
                .to_string(),
            "DIR_FORBIDDEN_ROOT"
        );
        if cfg!(windows) {
            assert_eq!(
                super::validate_document_dir(r"\\server\share")
                    .unwrap_err()
                    .to_string(),
                "DIR_FORBIDDEN_ROOT"
            );
        }
        let file = dir.join("notes.md");
        std::fs::write(&file, b"x").unwrap();
        for path in [file.clone(), file.join("sub")] {
            assert_eq!(
                super::validate_document_dir(path.to_string_lossy().as_ref())
                    .unwrap_err()
                    .to_string(),
                "DIR_NOT_DIRECTORY"
            );
        }
        let target = dir.join("a").join("..").join("b").join(".").join("c");
        let resolved = super::validate_document_dir(target.to_string_lossy().as_ref()).unwrap();
        let canon_dir = std::fs::canonicalize(&dir).unwrap();
        assert_eq!(resolved, canon_dir.join("b").join("c"));
        let existing = dir.join("b");
        std::fs::create_dir_all(&existing).unwrap();
        assert_eq!(
            super::validate_document_dir(existing.to_string_lossy().as_ref()).unwrap(),
            std::fs::canonicalize(&existing).unwrap()
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Windows：核心系统目录照旧拒绝；「用户目录们的父目录」不再是文档目录的禁项（导出目标是普通目录，不会被清空）。
    #[cfg(windows)]
    #[test]
    fn document_dir_rejects_system_directories_but_not_the_users_folder() {
        let system = std::env::var("SystemRoot").expect("SystemRoot must exist");
        for path in [
            system.clone(),
            format!(r"{system}\System32"),
            format!(r"{system}\..\Windows\Web"),
        ] {
            assert_eq!(
                super::validate_document_dir(&path).unwrap_err().to_string(),
                "DIR_FORBIDDEN_SYSTEM",
                "{path}"
            );
        }
        let drive = std::env::var("SystemDrive").expect("SystemDrive must exist");
        assert_eq!(
            super::validate_document_dir(&format!(r"{drive}\"))
                .unwrap_err()
                .to_string(),
            "DIR_FORBIDDEN_ROOT"
        );
        let users = PathBuf::from(format!(r"{drive}\")).join("Users");
        assert_eq!(
            super::validate_document_dir(users.to_string_lossy().as_ref()).unwrap(),
            std::fs::canonicalize(&users).unwrap()
        );
    }

    /// 类 Unix：临时目录对文档目录放行（目录自身与尚不存在的子目录都行），对存储目录仍是禁项；核心系统目录照旧拒绝。
    #[cfg(unix)]
    #[test]
    fn document_dir_allows_temp_directories_but_not_system_ones() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let name = format!("ziedit-doc-dir-{}-{stamp}", std::process::id());
        for path in [
            "/usr",
            "/usr/local/share",
            "/etc/ziedit",
            "/var/lib/ziedit",
            "/usr/../etc",
            "/root",
            "/proc",
        ] {
            assert_eq!(
                super::validate_document_dir(path).unwrap_err().to_string(),
                "DIR_FORBIDDEN_SYSTEM",
                "{path}"
            );
        }
        for base in ["/tmp", "/var/tmp"] {
            let target = PathBuf::from(base).join(&name);
            assert!(!target.exists(), "测试路径必须尚不存在: {target:?}");
            assert_eq!(
                super::validate_document_dir(target.to_string_lossy().as_ref()).unwrap(),
                std::fs::canonicalize(base).unwrap().join(&name)
            );
        }
        assert_eq!(
            super::validate_document_dir("/tmp").unwrap(),
            std::fs::canonicalize("/tmp").unwrap()
        );
        // 同一批路径对存储目录仍是禁项：两类目录的边界不串
        assert_eq!(
            super::validate_storage_dir("/tmp").unwrap_err().to_string(),
            "DIR_FORBIDDEN_SYSTEM"
        );
        assert_eq!(
            super::validate_storage_dir(&format!("/var/tmp/{name}"))
                .unwrap_err()
                .to_string(),
            "DIR_FORBIDDEN_SYSTEM"
        );
    }

    /// 运行期资产授权用的系统目录判决：各平台的盘符根 / 根目录与核心系统目录都拒绝，
    /// 普通目录放行；类 Unix 的临时目录不在核心系统目录之列。
    #[test]
    fn system_dir_verdict_covers_roots_and_core_directories() {
        use super::is_forbidden_system_dir;
        use std::path::Path;
        assert!(is_forbidden_system_dir(Path::new(if cfg!(windows) {
            r"C:\"
        } else {
            "/"
        })));
        for prefix in super::forbidden_system_prefixes() {
            assert!(is_forbidden_system_dir(&prefix), "{prefix:?}");
            assert!(
                is_forbidden_system_dir(&prefix.join("ziedit-probe")),
                "{}",
                prefix.display()
            );
        }
        let dir = storage_test_dir("system-verdict");
        assert!(!is_forbidden_system_dir(&dir));
        std::fs::remove_dir_all(dir).unwrap();
        #[cfg(target_os = "linux")]
        for path in ["/etc", "/proc", "/sys", "/usr", "/var/lib"] {
            assert!(is_forbidden_system_dir(Path::new(path)), "{path}");
        }
        #[cfg(target_os = "linux")]
        for path in ["/tmp", "/home", "/root"] {
            assert!(!is_forbidden_system_dir(Path::new(path)), "{path}");
        }
        // 运行期资产授权用的是核心系统目录表：/var/tmp 落在 /var 之下照常拒绝；放行它的是文档目录那一层策略
        #[cfg(target_os = "linux")]
        assert!(is_forbidden_system_dir(Path::new("/var/tmp")));
    }

    /// 符号链接后面再跟 `..`：裁决必须按文件系统的实际语义走（先过链接、再回上一级），
    /// 不能词法折叠成「链接所在目录的兄弟目录」——那样校验的是一个目录，实际读写的是另一个。
    #[test]
    fn dir_verdict_follows_the_real_path_when_a_link_precedes_parent_segments() {
        let base = storage_test_dir("link-then-parent");
        let system_subdir = super::forbidden_system_prefixes()
            .into_iter()
            .find(|dir| dir.is_dir())
            .and_then(|dir| {
                std::fs::read_dir(&dir)
                    .ok()?
                    .flatten()
                    .map(|entry| entry.path())
                    .find(|child| child.is_dir())
            })
            .expect("a subdirectory of a core system directory");
        let link = base.join("link");
        let linked = {
            #[cfg(windows)]
            {
                std::os::windows::fs::symlink_dir(&system_subdir, &link).is_ok()
            }
            #[cfg(not(windows))]
            {
                std::os::unix::fs::symlink(&system_subdir, &link).is_ok()
            }
        };
        if !linked {
            // 没有建链接的权限（未提权的 Windows 等）：清场后跳过，其余用例已覆盖裁决流程
            let _ = std::fs::remove_dir_all(&base);
            return;
        }
        let probe = link.join("..").join("ziedit-probe");
        let probe = probe.to_string_lossy().into_owned();
        // 类 Unix：link/.. 的真实位置是那个系统目录本身，它下面的子目录必须拒绝。
        // Windows：系统解析路径时先按字面折叠「链接\..」再处理重解析点，链接\..\x 实际读写的就是链接所在目录下的 x；
        // 裁决必须与之一致——校验的目录就是实际读写的目录，不能判成系统目录。
        #[cfg(not(windows))]
        {
            assert!(super::validate_storage_dir(&probe).is_err());
            assert!(super::validate_document_dir(&probe).is_err());
        }
        #[cfg(windows)]
        {
            let plain = std::fs::canonicalize(&base).unwrap().join("ziedit-probe");
            assert_eq!(super::validate_storage_dir(&probe).unwrap(), plain);
            assert!(super::validate_document_dir(&probe).is_ok());
        }
        // 对照：不经链接的同名路径只是普通目录下的子目录，放行
        let plain = base.join("ziedit-probe");
        assert!(super::validate_storage_dir(plain.to_string_lossy().as_ref()).is_ok());
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn viewer_path_blocks_expanded_extensions_unc_and_non_files() {
        for ext in [
            "a.chm",
            "a.iso",
            "a.img",
            "a.vhd",
            "a.vhdx",
            "a.docm",
            "a.xlsm",
            "a.pptm",
            "a.dotm",
            "a.xltm",
            "a.potm",
            "a.ppam",
            "a.iqy",
            "a.slk",
            "a.inf",
            "a.mht",
            "a.mhtml",
            "a.pyw",
            "a.mjs",
            "a.cjs",
            "a.applescript",
            "a.scptd",
            "a.action",
        ] {
            assert!(super::validate_viewer_path(ext).is_err(), "{ext}");
        }
        assert!(super::validate_viewer_path(r"\\server\share\doc.pdf").is_err());
        assert!(super::validate_viewer_path("//server/share/doc.pdf").is_err());
        assert!(super::validate_viewer_path(r"\\?\UNC\server\share\doc.pdf").is_err());

        let base = storage_test_dir("viewer-resolve");
        assert!(super::resolve_viewer_path(base.to_string_lossy().as_ref()).is_err());
        let missing = base.join("missing.pdf");
        assert!(super::resolve_viewer_path(missing.to_string_lossy().as_ref()).is_err());
        let ok = base.join("ok.pdf");
        std::fs::write(&ok, b"%PDF-1.4").unwrap();
        let resolved = super::resolve_viewer_path(ok.to_string_lossy().as_ref()).unwrap();
        assert!(resolved.is_file());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn viewer_path_multibyte_at_prefix_slice_boundary_does_not_panic() {
        // byte 8 落在 😀（4 字节 UTF-8）中间：旧实现 `trimmed[..8]` 字节切片 panic
        // （release 配置 panic=abort 直接杀掉整个应用）；判决应照常走完并给出正常结论
        //（.pdf 可交给系统默认程序打开）。
        assert!(super::validate_viewer_path("123456😀.pdf").is_ok());
        // verbatim UNC 前缀判决不受影响：前缀全 ASCII 时 byte 8 仍是字符边界
        assert!(super::validate_viewer_path(r"\\?\UNC\server\share\123456😀.pdf").is_err());
    }

    #[test]
    fn pure_filename_stem_rejects_traversal_separators_and_devices() {
        for bad in [
            "",
            "   ",
            ".",
            "..",
            "../escape",
            "..\\escape",
            "sub/part",
            "sub\\part",
            "C:part",
            "part*",
            "part?",
            "CON",
            "nul.txt",
            "trailing.",
        ] {
            let err = super::validate_pure_filename_stem(bad).unwrap_err();
            assert_eq!(err.code(), Some("INVALID_FILENAME_PREFIX"), "{bad:?}");
        }
        assert_eq!(
            super::validate_pure_filename_stem("chunk_2026-part").unwrap(),
            "chunk_2026-part"
        );
    }

    #[test]
    fn user_output_target_blocks_system_dirs_and_symlink_targets() {
        let base = storage_test_dir("output-target-guard");
        let normal = base.join("out.txt");
        assert!(super::validate_user_output_target(&normal, false).is_ok());
        assert_eq!(
            super::validate_user_output_target(std::path::Path::new("relative.txt"), false)
                .unwrap_err()
                .code(),
            Some("SYSTEM_PATH_FORBIDDEN")
        );

        let real_file = base.join("real.txt");
        std::fs::write(&real_file, b"keep").unwrap();
        let link_file = base.join("link.txt");
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_file(&real_file, &link_file).is_ok();
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&real_file, &link_file).is_ok();
        if linked {
            let err = super::validate_user_output_target(&link_file, false).unwrap_err();
            assert_eq!(err.code(), Some("SYMLINK_TARGET_REJECTED"));
            assert!(super::validate_user_output_target(&link_file, true).is_ok());
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn macos_volumes_and_user_temp_dir_are_allowed_while_system_targets_stay_blocked() {
        use std::path::Path;
        let temp_roots = vec![
            PathBuf::from("/tmp"),
            PathBuf::from("/private/tmp"),
            PathBuf::from("/var/tmp"),
            PathBuf::from("/private/var/folders/ab/cdef/T"),
        ];
        // 外接硬盘 / U 盘与 macOS 用户临时目录均放行
        for allowed in [
            "/Volumes/USB",
            "/Volumes/ExternalSSD/Project/notes.md",
            "/private/var/folders/ab/cdef/T/ziedit-export",
            "/tmp/out",
        ] {
            assert!(
                super::is_macos_volume_allowed(Path::new(allowed), &temp_roots),
                "{allowed} must be allowed on macOS"
            );
        }
        // 核心系统目录（含软链解引用后落入 /System、/Library、/private/var/db 的真实路径）仍被严格拒绝
        for blocked in [
            "/",
            "/System",
            "/System/Library/CoreServices",
            "/Library/Preferences",
            "/private/var/db",
            "/root",
        ] {
            assert!(
                !super::is_macos_volume_allowed(Path::new(blocked), &temp_roots),
                "{blocked} must remain blocked on macOS"
            );
        }
        assert!(
            !super::MACOS_FORBIDDEN_SYSTEM_PREFIXES.contains(&"/Volumes"),
            "/Volumes must not be in macOS forbidden system prefixes"
        );
    }

    #[test]
    fn resolve_gate_config_dir_enforces_absolute_non_device_path() {
        assert_eq!(super::resolve_gate_config_dir(None, None).unwrap(), None);
        assert_eq!(
            super::resolve_gate_config_dir(Some("  "), Some("")).unwrap(),
            None
        );
        let abs = std::env::temp_dir().join("ziedit-gate-config-test");
        let abs_str = abs.to_string_lossy().into_owned();
        assert_eq!(
            super::resolve_gate_config_dir(Some(&abs_str), None).unwrap(),
            Some(abs.clone())
        );
        assert_eq!(
            super::resolve_gate_config_dir(None, Some(&abs_str)).unwrap(),
            Some(abs.clone())
        );
        let primary = std::env::temp_dir().join("ziedit-gate-primary");
        let primary_str = primary.to_string_lossy().into_owned();
        assert_eq!(
            super::resolve_gate_config_dir(Some(&primary_str), Some(&abs_str)).unwrap(),
            Some(primary)
        );
        assert!(super::resolve_gate_config_dir(Some("relative/config"), None).is_err());
        assert!(super::resolve_gate_config_dir(Some(r"\\.\NUL"), None).is_err());
    }
}
