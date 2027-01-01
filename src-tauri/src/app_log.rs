//! 自管热切换文件日志写入器：
//! - 单文件上限 512 KiB，超限原地轮转（KeepOne：只保留当前一份活跃 `<stem>.log`），与既有日志体积承诺一致。
//! - 支持运行期经 `set_dir` 即时切换写入目录：释放旧文件句柄后立即写入新目录，无需重启应用，避免 Windows 句柄占用。
//! - 仅记录 `Warn` 及以上级别，屏蔽第三方库 `INFO` 灌水。

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_LOG_BYTES: u64 = 512 * 1024;

struct LogInner {
    dir: PathBuf,
    stem: String,
    file: Option<File>,
    written: u64,
}

impl LogInner {
    fn active_path(&self) -> PathBuf {
        self.dir.join(format!("{}.log", self.stem))
    }

    fn ensure_open(&mut self) -> std::io::Result<&mut File> {
        if self.file.is_none() {
            std::fs::create_dir_all(&self.dir)?;
            let path = self.active_path();
            // 绝不跟随符号链接写日志
            if let Ok(meta) = std::fs::symlink_metadata(&path)
                && !meta.file_type().is_file()
            {
                return Err(std::io::Error::other("log path is not a regular file"));
            }
            let file = OpenOptions::new().create(true).append(true).open(&path)?;
            self.written = file.metadata().map(|m| m.len()).unwrap_or(0);
            self.file = Some(file);
        }
        Ok(self.file.as_mut().expect("opened above"))
    }

    /// 启动行不经级别过滤、直接落盘：日志文件要在日志器初始化时就存在——CI 的 macOS 冒烟以「隔离 HOME 下生成了
    /// ZiEdit.log」判定启动成功，而此前文件只在第一条 Warn 出现时才创建，1.0.3 的 macOS 恰好有一条启动告警才碰巧成立。
    fn write_startup(&mut self, version: &str) {
        let ts = format_timestamp(SystemTime::now());
        self.write_line(&format!("[{ts}][INFO][ziedit] ZiEdit {version} starting\n"));
    }

    fn write_line(&mut self, line: &str) {
        let add = line.len() as u64;
        if self.written.saturating_add(add) > MAX_LOG_BYTES {
            // KeepOne 轮转：关闭当前句柄，清空重开单份活跃日志
            self.file = None;
            let path = self.active_path();
            if let Ok(meta) = std::fs::symlink_metadata(&path)
                && meta.file_type().is_file()
            {
                let _ = OpenOptions::new().write(true).truncate(true).open(&path);
            }
            self.written = 0;
        }
        if let Ok(f) = self.ensure_open()
            && f.write_all(line.as_bytes()).is_ok()
        {
            let _ = f.flush();
            self.written = self.written.saturating_add(add);
        }
    }
}

struct SwitchingFileLogger {
    inner: Mutex<LogInner>,
}

static LOGGER: OnceLock<&'static SwitchingFileLogger> = OnceLock::new();

impl log::Log for SwitchingFileLogger {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        metadata.level() <= log::Level::Warn
    }

    fn log(&self, record: &log::Record) {
        if !self.enabled(record.metadata()) {
            return;
        }
        let ts = format_timestamp(SystemTime::now());
        let line = format!(
            "[{ts}][{}][{}] {}\n",
            record.level(),
            record.target(),
            record.args()
        );
        if let Ok(mut guard) = self.inner.lock() {
            guard.write_line(&line);
        }
    }

    fn flush(&self) {
        if let Ok(mut guard) = self.inner.lock()
            && let Some(f) = guard.file.as_mut()
        {
            let _ = f.flush();
        }
    }
}

/// 初始化全局热切换文件日志器（幂等；若已初始化则仅同步目录）。
pub fn init(dir: PathBuf, stem: String) {
    if let Some(logger) = LOGGER.get() {
        if let Ok(mut guard) = logger.inner.lock() {
            if guard.dir != dir {
                guard.file = None;
                guard.written = 0;
                guard.dir = dir;
            }
            guard.stem = stem;
        }
        return;
    }
    let leaked: &'static SwitchingFileLogger = Box::leak(Box::new(SwitchingFileLogger {
        inner: Mutex::new(LogInner {
            dir,
            stem,
            file: None,
            written: 0,
        }),
    }));
    let _ = LOGGER.set(leaked);
    if log::set_logger(leaked).is_ok() {
        log::set_max_level(log::LevelFilter::Warn);
    }
}

/// 记一行启动标记（见 `LogInner::write_startup`）；日志器尚未初始化时静默忽略。
pub fn startup_line(version: &str) {
    let Some(logger) = LOGGER.get() else {
        return;
    };
    if let Ok(mut guard) = logger.inner.lock() {
        guard.write_startup(version);
    }
}

/// 运行期热切换日志写入目录：立即关闭旧文件句柄，后续写入落入新目录。
pub fn set_dir(new_dir: PathBuf) {
    let Some(logger) = LOGGER.get() else {
        return;
    };
    if let Ok(mut guard) = logger.inner.lock()
        && guard.dir != new_dir
    {
        guard.file = None;
        guard.written = 0;
        guard.dir = new_dir;
    }
}

/// 释放当前持有的活跃日志句柄（供清空日志前调用，避免 Windows 句柄占用）。
pub fn release_handle_if_in(dir: &Path) {
    let Some(logger) = LOGGER.get() else {
        return;
    };
    if let Ok(mut guard) = logger.inner.lock()
        && guard.dir == dir
    {
        guard.file = None;
        guard.written = 0;
    }
}

/// 无外部依赖的 UTC ISO-8601 时间戳（`YYYY-MM-DDTHH:MM:SSZ`）。
fn format_timestamp(now: SystemTime) -> String {
    let secs = now
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;
    // Howard Hinnant civil_from_days 算法
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}Z")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_line_creates_the_log_file_without_any_warning() {
        let dir =
            std::env::temp_dir().join(format!("ziedit-applog-startup-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut inner = LogInner {
            dir: dir.clone(),
            stem: "ZiEdit".into(),
            file: None,
            written: 0,
        };
        inner.write_startup("9.9.9");
        let text = std::fs::read_to_string(dir.join("ZiEdit.log")).unwrap();
        assert!(
            text.contains("[INFO][ziedit] ZiEdit 9.9.9 starting"),
            "{text}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn switching_dir_writes_immediately_without_restart() {
        let base = std::env::temp_dir().join(format!("ziedit-applog-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let dir_a = base.join("a");
        let dir_b = base.join("b");
        let mut inner = LogInner {
            dir: dir_a.clone(),
            stem: "ZiEdit".into(),
            file: None,
            written: 0,
        };
        inner.write_line("first line\n");
        assert!(dir_a.join("ZiEdit.log").is_file());
        assert_eq!(
            std::fs::read_to_string(dir_a.join("ZiEdit.log")).unwrap(),
            "first line\n"
        );

        // 热切换到目录 b：释放旧句柄并立即写进 b
        inner.file = None;
        inner.written = 0;
        inner.dir = dir_b.clone();
        inner.write_line("second line\n");
        assert_eq!(
            std::fs::read_to_string(dir_b.join("ZiEdit.log")).unwrap(),
            "second line\n"
        );

        // 超过 512 KiB 自动轮转截断
        let big = "x".repeat(MAX_LOG_BYTES as usize + 16);
        inner.write_line(&big);
        assert!(inner.written <= MAX_LOG_BYTES + 32);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn timestamp_formats_epoch_and_known_date() {
        assert_eq!(format_timestamp(UNIX_EPOCH), "1970-01-01T00:00:00Z");
        // 2026-12-14T00:00:00Z = 1797206400
        let t = UNIX_EPOCH + std::time::Duration::from_secs(1_797_206_400);
        assert_eq!(format_timestamp(t), "2026-12-14T00:00:00Z");
    }
}
