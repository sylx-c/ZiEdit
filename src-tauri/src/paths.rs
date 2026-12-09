// paths —— 应用目录裁决（ADR 014：开发态配置隔离）
// dev（debug 构建）与安装版共用标识 dev.ziedit.app：若不隔离，`npm run tauri dev` 的
// 会话/最近打开/收藏/设置/恢复快照会写进真实配置目录，安装版启动即恢复开发残留
// （实测：安装首启直接恢复了开发时打开的标签组与目录跟随树根）。
// debug 构成的配置目录一律加 `-dev` 后缀；release 原样（用户真实数据不动）。
// 日志目录不隔离：tauri-plugin-log 的 targets 在 AppHandle 就绪前构建取不到
// app_log_dir，而日志不参与启动恢复，共享无用户可见后果（权衡记录见 ADR 014）。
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

pub fn validate_viewer_path(path: &str) -> Result<(), crate::error::ZiEditError> {
    reject_device_path(path)?;
    reject_viewer_extension(path)?;
    // 符号链接按链接名可以通过 pdf 检查，真正打开的是目标。能解析时再查目标。
    if let Ok(canon) = std::fs::canonicalize(path) {
        let canon = canon.to_string_lossy();
        reject_device_path(&canon)?;
        reject_viewer_extension(&canon)?;
    }
    Ok(())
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

/// 应用配置目录（会话/设置/最近/恢复快照/备份的唯一根）
pub fn config_dir(app: &tauri::AppHandle) -> Result<PathBuf, crate::error::ZiEditError> {
    app.path()
        .app_config_dir()
        .map(with_profile)
        .map_err(|e| crate::error::ZiEditError::Msg(format!("Cannot get config directory: {e}")))
}

/// 自定义存储目录（恢复快照 / 历史备份，ADR 012 v2）裁决：目录可以指向任意普通文件夹，但 MUST NOT
/// 落到盘符根 / 根目录 / UNC 共享根、操作系统核心系统目录（及其子目录）、设备路径或普通文件上——
/// 这些位置一旦执行「一键清空」就是数据灾难。
/// 错误哨兵（前端 i18n 据此本地化，不向用户透出英文）：`DIR_FORBIDDEN_ROOT`（根目录 / 相对路径）、
/// `DIR_FORBIDDEN_SYSTEM`（系统目录）、`DIR_NOT_DIRECTORY`（普通文件）。
/// 已存在的路径先 `canonicalize` 再判一次（符号链接 / 重解析点指进系统目录同样拒绝）；尚不存在的
/// 路径按最近存在的祖先裁决。返回裁决后的路径：已存在即规范路径，否则为规范祖先 + 余下各段。
pub fn validate_storage_dir(path: &str) -> Result<PathBuf, crate::error::ZiEditError> {
    use crate::error::ZiEditError;
    let trimmed = path.trim();
    reject_device_path(trimmed)?;
    let given = std::path::Path::new(trimmed);
    if !given.is_absolute() {
        return Err(ZiEditError::Msg("DIR_FORBIDDEN_ROOT:relative".into()));
    }
    let lexical = lexical_normalize(given);
    reject_forbidden_storage_path(&lexical)?;
    // 最近存在的祖先：符号链接 / 重解析点在这一步解析成真实路径
    let mut ancestor = lexical;
    let mut trailing: Vec<std::ffi::OsString> = Vec::new();
    loop {
        match std::fs::symlink_metadata(&ancestor) {
            Ok(_) => break,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let name = ancestor
                    .file_name()
                    .map(ToOwned::to_owned)
                    .ok_or_else(|| ZiEditError::Msg("DIR_NOT_DIRECTORY".into()))?;
                let parent = ancestor
                    .parent()
                    .map(std::path::Path::to_path_buf)
                    .ok_or_else(|| ZiEditError::Msg("DIR_FORBIDDEN_ROOT".into()))?;
                trailing.push(name);
                ancestor = parent;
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
        resolved.push(segment);
    }
    // 精确禁项（如 /tmp）只禁目录自身；拼回不存在的尾段后再判，避免误拒其直接子目录。
    reject_forbidden_storage_path(&resolved)?;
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
fn path_is_within(child: &std::path::Path, parent: &std::path::Path) -> bool {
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
fn is_storage_root(path: &std::path::Path) -> bool {
    use std::path::Component;
    let mut components = path.components();
    match (components.next(), components.next()) {
        (Some(Component::RootDir), None) => true,
        (Some(Component::Prefix(_)), Some(Component::RootDir)) => components.next().is_none(),
        _ => false,
    }
}

/// 操作系统核心系统目录：`Ok(前缀列表, 精确匹配列表)`。前缀列表连带子目录一并拒绝；
/// 精确匹配列表只拒绝目录本身（其下是各用户目录，用户自己的文件夹必须放行）。
fn forbidden_storage_dirs() -> (Vec<PathBuf>, Vec<PathBuf>) {
    let mut prefixes: Vec<PathBuf> = Vec::new();
    let mut exact: Vec<PathBuf> = Vec::new();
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
        if let Some(drive) = std::env::var_os("SystemDrive") {
            // 环境变量形如 `C:`（盘符相对，非绝对路径）：补上分隔符才是盘符根
            let drive = PathBuf::from(format!("{}\\", drive.to_string_lossy()));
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
            exact.push(drive.join("Users"));
        }
    } else if cfg!(target_os = "macos") {
        prefixes.extend(
            [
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
                "/Volumes",
                "/cores",
                "/dev",
                "/proc",
            ]
            .iter()
            .map(PathBuf::from),
        );
        exact.extend(
            ["/Users", "/root", "/tmp", "/private/tmp"]
                .iter()
                .map(PathBuf::from),
        );
    } else {
        prefixes.extend(
            [
                "/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/var", "/boot", "/proc",
                "/sys", "/dev", "/run", "/snap", "/opt",
            ]
            .iter()
            .map(PathBuf::from),
        );
        exact.extend(["/home", "/root", "/tmp"].iter().map(PathBuf::from));
    }
    // 系统目录本身也走一次规范路径（Windows 环境变量可能是 8.3 短名或符号链接）
    let canon = |p: &PathBuf| std::fs::canonicalize(p).unwrap_or_else(|_| p.clone());
    (
        prefixes.iter().map(canon).collect(),
        exact.iter().map(canon).collect(),
    )
}

fn reject_forbidden_storage_path(path: &std::path::Path) -> Result<(), crate::error::ZiEditError> {
    if is_storage_root(path) {
        return Err(crate::error::ZiEditError::Msg("DIR_FORBIDDEN_ROOT".into()));
    }
    let (prefixes, exact) = forbidden_storage_dirs();
    if prefixes.iter().any(|dir| path_is_within(path, dir))
        || exact
            .iter()
            .any(|dir| path_is_within(path, dir) && path_is_within(dir, path))
    {
        return Err(crate::error::ZiEditError::Msg(
            "DIR_FORBIDDEN_SYSTEM".into(),
        ));
    }
    Ok(())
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
}
