//! Bounded, offline OOXML extraction. ZIP reads use the file engine's chunk cache.
pub mod docx;
pub mod ods;
pub mod pdf;
pub mod pptx;
pub mod xlsx;

use crate::file_engine::{CHUNK, ChunkCache};
use quick_xml::{Reader, events::Event};
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;

pub const TEXT_LIMIT: usize = 10 * 1024 * 1024;
pub const WINDOW_BYTES: usize = 4 * 1024 * 1024;
/// 单条目真实流式解压硬上限（128 MiB，不采信 ZIP 头自报体积）
pub const STREAM_ENTRY_LIMIT: u64 = 128 * 1024 * 1024;
/// [`BoundedReader`] 超限时产出的 `io::Error` 哨兵串
pub const BOUNDED_READER_LIMIT_ERR: &str = "OOXML_XML_LIMIT";
pub type Result<T> = std::result::Result<T, String>;

/// 真实流式字节计数包装器：不依赖 ZIP 中央目录声明的未压缩体积，
/// 一旦底层读取的真实字节总数超过 `limit`，立即中止并返回 `io::Error::other("OOXML_XML_LIMIT")`。
pub struct BoundedReader<R> {
    inner: R,
    limit: u64,
    read: u64,
    exceeded: bool,
}

impl<R> BoundedReader<R> {
    pub fn new(inner: R, limit: u64) -> Self {
        Self {
            inner,
            limit,
            read: 0,
            exceeded: false,
        }
    }

    pub fn bytes_read(&self) -> u64 {
        self.read
    }

    pub fn exceeded(&self) -> bool {
        self.exceeded
    }
}

impl<R: Read> Read for BoundedReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.exceeded {
            return Err(std::io::Error::other(BOUNDED_READER_LIMIT_ERR));
        }
        if buf.is_empty() {
            return Ok(0);
        }
        let remaining = self.limit.saturating_sub(self.read);
        if remaining == 0 {
            let mut probe = [0u8; 1];
            let n = self.inner.read(&mut probe)?;
            if n > 0 {
                self.read = self.read.saturating_add(n as u64);
                self.exceeded = true;
                return Err(std::io::Error::other(BOUNDED_READER_LIMIT_ERR));
            }
            return Ok(0);
        }
        let cap = usize::try_from(remaining.saturating_add(1)).unwrap_or(usize::MAX);
        let to_read = buf.len().min(cap);
        let n = self.inner.read(&mut buf[..to_read])?;
        self.read = self.read.saturating_add(n as u64);
        if self.read > self.limit {
            self.exceeded = true;
            return Err(std::io::Error::other(BOUNDED_READER_LIMIT_ERR));
        }
        Ok(n)
    }
}

pub struct PackageReader {
    cache: ChunkCache,
    position: u64,
}
impl PackageReader {
    pub fn open(path: &str) -> Result<Self> {
        let cache = ChunkCache::open(Path::new(path)).map_err(|e| e.to_string())?;
        if cache.len() > 100 * 1024 * 1024 {
            return Err("PACKAGE_LIMIT:100MiB".into());
        }
        Ok(Self { cache, position: 0 })
    }
}
impl Read for PackageReader {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        if self.position >= self.cache.len() || out.is_empty() {
            return Ok(0);
        }
        let block = self.cache.read_chunk(self.position / CHUNK as u64)?;
        let offset = self.position as usize % CHUNK;
        let n = out.len().min(block.len() - offset);
        out[..n].copy_from_slice(&block[offset..offset + n]);
        self.position += n as u64;
        Ok(n)
    }
}
impl Seek for PackageReader {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        let next = match pos {
            SeekFrom::Start(n) => i128::from(n),
            SeekFrom::End(n) => i128::from(self.cache.len()) + i128::from(n),
            SeekFrom::Current(n) => i128::from(self.position) + i128::from(n),
        };
        self.position =
            u64::try_from(next).map_err(|_| std::io::Error::other("invalid ZIP seek"))?;
        Ok(self.position)
    }
}
pub type Package = zip::ZipArchive<PackageReader>;
pub fn package(path: &str) -> Result<Package> {
    let cache = ChunkCache::open(Path::new(path)).map_err(|e| e.to_string())?;
    if cache.len() > 100 * 1024 * 1024 {
        return Err("OOXML_PACKAGE_LIMIT:100MiB".into());
    }
    // 条目数与声明体积预检对全部包管线（docx / pptx / ods …）生效，先于内核物化中央目录
    zip_bomb_precheck(path)?;
    zip::ZipArchive::new(PackageReader { cache, position: 0 }).map_err(|e| e.to_string())
}

pub fn xml(
    zip: &mut Package,
    name: &str,
    limit: u64,
    mut visit: impl FnMut(Event<'_>) -> Result<()>,
) -> Result<()> {
    let effective_limit = limit.min(STREAM_ENTRY_LIMIT);
    let entry = zip
        .by_name(name)
        .map_err(|e| format!("OOXML_ENTRY:{name}: {e}"))?;
    if entry.size() > effective_limit {
        return Err(format!("OOXML_XML_LIMIT:{name}"));
    }
    let bounded = BoundedReader::new(
        entry.take(effective_limit.saturating_add(1)),
        effective_limit,
    );
    let mut reader = Reader::from_reader(BufReader::with_capacity(CHUNK, bounded));
    reader.config_mut().expand_empty_elements = true;
    let mut buf = Vec::new();
    loop {
        let event = match reader.read_event_into(&mut buf) {
            Ok(ev) => ev,
            Err(e) => {
                if reader.get_ref().get_ref().exceeded()
                    || e.to_string()
                        .contains("larger than its declared uncompressed size")
                {
                    return Err(format!("OOXML_XML_LIMIT:{name}"));
                }
                return Err(format!("OOXML_XML:{e}"));
            }
        };
        if matches!(event, Event::Eof) {
            if reader.get_ref().get_ref().exceeded() {
                return Err(format!("OOXML_XML_LIMIT:{name}"));
            }
            break;
        }
        if matches!(event, Event::DocType(_)) {
            return Err("OOXML_DTD_UNSUPPORTED".into());
        }
        visit(event)?;
        buf.clear();
    }
    Ok(())
}
pub fn attr(e: &quick_xml::events::BytesStart<'_>, key: &str) -> Result<Option<String>> {
    for a in e.attributes() {
        let a = a.map_err(|e| e.to_string())?;
        if a.key.as_ref() == key {
            return a
                .normalized_value(quick_xml::XmlVersion::Implicit1_0)
                .map(|s| Some(s.into_owned()))
                .map_err(|e| e.to_string());
        }
    }
    Ok(None)
}

/// quick-xml 0.42 起 Reader 把实体引用拆成独立的 `Event::GeneralRef`（内容为 `&` 与 `;` 之间的名称），
/// 文本回调必须显式解码，否则 `&amp;` 等实体会被静默丢弃。命名实体走预定义解析器，
/// 数字引用（`#N` / `#xH`）按码位还原；未定义实体有界报错，不猜测。
pub fn resolve_ref(name: &str) -> Result<String> {
    if let Some(text) = quick_xml::escape::resolve_xml_entity(name) {
        return Ok(text.to_owned());
    }
    let code = name.strip_prefix('#').ok_or("OOXML_UNKNOWN_ENTITY")?;
    let code_point = if let Some(hex) = code.strip_prefix('x').or_else(|| code.strip_prefix('X')) {
        u32::from_str_radix(hex, 16).map_err(|_| "OOXML_UNKNOWN_ENTITY")?
    } else {
        code.parse::<u32>().map_err(|_| "OOXML_UNKNOWN_ENTITY")?
    };
    char::from_u32(code_point)
        .map(|c| c.to_string())
        .ok_or("OOXML_UNKNOWN_ENTITY".into())
}
/// 旧版二进制容器哨兵：.wps/.et/.dps 扩展但容器非 ZIP（OLE/私有二进制）
/// → 显式「另存为」指引（先另存为 docx/xlsx/pptx），不猜测解析、
/// 不静默。PK 头（实为 OOXML/ODF 包，新格式或改名文件）照常走对应管线。
pub fn reject_legacy_container(path: &str) -> Result<()> {
    let ext = std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if !matches!(ext.as_str(), "wps" | "et" | "dps") {
        return Ok(());
    }
    use std::io::Read as _;
    let mut head = [0u8; 2];
    let read = std::fs::File::open(path)
        .and_then(|mut f| f.read_exact(&mut head).map(|()| 2usize))
        .unwrap_or(0);
    if read == 2 && &head != b"PK" {
        return Err(
            "LEGACY_OLE_PACKAGE:旧版二进制格式暂不支持，请先另存为 docx/xlsx/pptx 再试".into(),
        );
    }
    Ok(())
}

pub fn window(from: u64, to: u64) -> Result<std::ops::Range<usize>> {
    if from == 0 || to < from {
        return Err("OOXML_WINDOW:1-based, to >= from".into());
    }
    Ok(usize::try_from(from - 1).map_err(|e| e.to_string())?
        ..usize::try_from(to.min(from.saturating_add(4999))).map_err(|e| e.to_string())?)
}

// ---- ZIP 体积预检（压缩炸弹防线，置于 calamine 之前）----

/// ZIP 条目未压缩体积上限：单条目 / 累计 / 条目数。超限即显式哨兵，不解压任何条目。
pub struct ZipBombLimits {
    pub entry: u64,
    pub total: u64,
    pub count: usize,
}
pub const ZIP_BOMB_LIMITS: ZipBombLimits = ZipBombLimits {
    entry: 256 << 20,
    total: 512 << 20,
    count: 10_000,
};

/// 超限维度（哨兵文本与同族 `OOXML_*_LIMIT` 同格式，前端按前缀 contains 识别）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ZipBombViolation {
    Entry,
    Total,
    Entries,
}
impl std::fmt::Display for ZipBombViolation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            ZipBombViolation::Entry => "OOXML_ZIP_BOMB_LIMIT:entry:256MiB",
            ZipBombViolation::Total => "OOXML_ZIP_BOMB_LIMIT:total:512MiB",
            ZipBombViolation::Entries => "OOXML_ZIP_BOMB_LIMIT:entries:10000",
        })
    }
}

/// 纯函数判决：条目数先判；逐条目判单条目上限，再饱和累加判累计上限（u64 极值不 panic）。
pub fn check_zip_entry_sizes(
    count: usize,
    sizes: impl Iterator<Item = u64>,
    limits: &ZipBombLimits,
) -> std::result::Result<(), ZipBombViolation> {
    if count > limits.count {
        return Err(ZipBombViolation::Entries);
    }
    let mut total = 0u64;
    for size in sizes {
        if size > limits.entry {
            return Err(ZipBombViolation::Entry);
        }
        total = total.saturating_add(size);
        if total > limits.total {
            return Err(ZipBombViolation::Total);
        }
    }
    Ok(())
}

/// EOCD（End of Central Directory）声明的条目总数：只读文件尾部（EOCD 22 字节 + 注释至多 64KiB）
/// 与其指向的 ZIP64 EOCD 记录，不解析中央目录。查找顺序与 zip 内核一致——自文件尾向前取
/// 第一个注释长度自洽的 EOCD。非 ZIP / 截断 → None（预检照旧放行，由后续解析出类型化错误）。
fn declared_entry_count(file: &mut std::fs::File) -> Option<u64> {
    fn le<const N: usize>(b: &[u8], at: usize) -> Option<u64> {
        let mut v = [0u8; 8];
        v[..N].copy_from_slice(b.get(at..at + N)?);
        Some(u64::from_le_bytes(v))
    }
    const EOCD: u32 = 0x0605_4b50;
    const EOCD64: u32 = 0x0606_4b50;
    const LOCATOR64: u32 = 0x0706_4b50;
    const EOCD_LEN: usize = 22;
    let len = file.metadata().ok()?.len();
    if len < EOCD_LEN as u64 {
        return None;
    }
    let tail_len = len.min(EOCD_LEN as u64 + 65_535);
    let mut tail = vec![0u8; tail_len as usize];
    file.seek(SeekFrom::Start(len - tail_len)).ok()?;
    file.read_exact(&mut tail).ok()?;
    let mut eocd = None;
    for i in (0..=tail.len() - EOCD_LEN).rev() {
        if le::<4>(&tail, i) != Some(u64::from(EOCD)) {
            continue;
        }
        let comment = le::<2>(&tail, i + 20)?;
        if i as u64 + EOCD_LEN as u64 + comment <= len {
            eocd = Some(i);
            break;
        }
    }
    let eocd = eocd?;
    let entries = le::<2>(&tail, eocd + 10)?;
    if entries != 0xFFFF {
        return Some(entries);
    }
    // ZIP64：EOCD 之前紧邻定位符，指向 ZIP64 EOCD 记录（条目总数为 u64，偏移 32）
    let locator = eocd.checked_sub(20)?;
    if le::<4>(&tail, locator) != Some(u64::from(LOCATOR64)) {
        return Some(entries);
    }
    let mut record = [0u8; 40];
    file.seek(SeekFrom::Start(le::<8>(&tail, locator + 8)?))
        .ok()?;
    file.read_exact(&mut record).ok()?;
    if le::<4>(&record, 0) != Some(u64::from(EOCD64)) {
        return Some(entries);
    }
    le::<8>(&record, 32)
}

/// 文件级预检：先按 EOCD 声明的条目总数拒掉条目数超限的归档（在内核为整份中央目录分配
/// 元数据之前生效），再只读 ZIP 中央目录（`ZipArchive::new` + `by_index_data`，不触碰任何
/// 条目数据，ZIP64 声明体积由内核按 u64 解析），声明体积经 [`check_zip_entry_sizes`] 判决。
/// 非 ZIP / 截断 / 不可读归档放行——由调用方出类型化错误（calamine 的 `XLSX_OPEN`、
/// `package()` 的内核错误），预检不重复其职责，也不会 panic。判决依据是**声明**体积：谎报
/// （声明小、实际大）的归档不在此处拦截，依赖 zip 内核读取时的「超出声明体积即报错」上限
/// 与各管线的文本上限兜底。
pub fn zip_bomb_precheck(path: &str) -> Result<()> {
    let mut file = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(_) => return Ok(()),
    };
    if let Some(n) = declared_entry_count(&mut file)
        && n > ZIP_BOMB_LIMITS.count as u64
    {
        return Err(ZipBombViolation::Entries.to_string());
    }
    let archive = match zip::ZipArchive::new(BufReader::new(file)) {
        Ok(a) => a,
        Err(_) => return Ok(()),
    };
    let n = archive.len();
    if n > ZIP_BOMB_LIMITS.count {
        return Err(ZipBombViolation::Entries.to_string());
    }
    let mut sizes = Vec::with_capacity(n);
    for i in 0..n {
        sizes.push(archive.by_index_data(i).map_err(|e| e.to_string())?.size());
    }
    check_zip_entry_sizes(n, sizes.into_iter(), &ZIP_BOMB_LIMITS).map_err(|v| v.to_string())
}

#[cfg(test)]
pub fn fixture(entries: &[(&str, &str)], name: &str) -> String {
    use std::io::Write;
    let dir = std::env::temp_dir().join(format!("ZiEdit-ooxml-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join(name);
    let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
    for (name, text) in entries {
        zip.start_file(*name, zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(text.as_bytes()).unwrap();
    }
    zip.finish().unwrap();
    path.to_string_lossy().into_owned()
}

/// 手工装配的单条目 ZIP64 归档（测试夹具）：Stored 条目，本地头与中央目录以 ZIP64 扩展字段
/// 声明未压缩体积 `declared`，实际数据仅 4 字节（谎报体积的敌意形态——预检只看声明，不触碰数据）。
#[cfg(test)]
pub(crate) fn zip64_single_entry(name: &str, declared: u64) -> Vec<u8> {
    let mut v: Vec<u8> = Vec::new();
    macro_rules! le16 {
        ($x:expr) => {
            v.extend(($x as u16).to_le_bytes())
        };
    }
    macro_rules! le32 {
        ($x:expr) => {
            v.extend(($x as u32).to_le_bytes())
        };
    }
    macro_rules! le64 {
        ($x:expr) => {
            v.extend(($x as u64).to_le_bytes())
        };
    }
    // local file header（ZIP64：大小字段 0xFFFFFFFF，真值在扩展字段）
    le32!(0x0403_4b50);
    le16!(45);
    le16!(0);
    le16!(0);
    le16!(0);
    le16!(0);
    le32!(0);
    le32!(0xFFFF_FFFF);
    le32!(0xFFFF_FFFF);
    le16!(name.len());
    le16!(20);
    v.extend(name.as_bytes());
    le16!(0x0001);
    le16!(16);
    le64!(declared);
    le64!(4);
    v.extend(b"abcd");
    let cd_offset = v.len() as u64;
    // central directory header
    le32!(0x0201_4b50);
    le16!(45);
    le16!(45);
    le16!(0);
    le16!(0);
    le16!(0);
    le16!(0);
    le32!(0);
    le32!(0xFFFF_FFFF);
    le32!(0xFFFF_FFFF);
    le16!(name.len());
    le16!(28);
    le16!(0);
    le16!(0);
    le16!(0);
    le32!(0);
    le32!(0xFFFF_FFFF);
    v.extend(name.as_bytes());
    le16!(0x0001);
    le16!(24);
    le64!(declared);
    le64!(4);
    le64!(0);
    let cd_size = v.len() as u64 - cd_offset;
    let z64_offset = v.len() as u64;
    // ZIP64 end of central directory（record size = 记录扣除签名与本字段后的字节数 = 44）
    le32!(0x0606_4b50);
    le64!(44);
    le16!(45);
    le16!(45);
    le32!(0);
    le32!(0);
    le64!(1);
    le64!(1);
    le64!(cd_size);
    le64!(cd_offset);
    // ZIP64 end of central directory locator
    le32!(0x0706_4b50);
    le32!(0);
    le64!(z64_offset);
    le32!(1);
    // end of central directory（0xFFFFFFFF 指向 ZIP64 记录）
    le32!(0x0605_4b50);
    le16!(0);
    le16!(0);
    le16!(0xFFFF);
    le16!(0xFFFF);
    le32!(0xFFFF_FFFF);
    le32!(0xFFFF_FFFF);
    le16!(0);
    v
}

#[cfg(test)]
mod tests {
    use super::*;
    /// 旧版二进制容器哨兵——.wps/.et/.dps 非 ZIP → 显式另存为指引；
    /// PK 头（OOXML/ODF 内容）与其它扩展不受影响。
    #[test]
    fn legacy_ole_package_rejected_with_guidance() {
        let dir = std::env::temp_dir().join("ZiEdit-ole-sniff");
        std::fs::create_dir_all(&dir).unwrap();
        let ole = dir.join("old.wps");
        std::fs::write(&ole, [0xD0u8, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]).unwrap();
        let err = reject_legacy_container(ole.to_str().unwrap())
            .err()
            .unwrap();
        assert!(err.starts_with("LEGACY_OLE_PACKAGE:"), "{err}");
        assert!(err.contains("另存为"));
        // PK 头的 .wps（OOXML/ODF 内容）：放行走对应管线
        let pk = dir.join("new.et");
        std::fs::write(&pk, b"PK\x03\x04 rest").unwrap();
        assert!(reject_legacy_container(pk.to_str().unwrap()).is_ok());
        // 其它扩展不判
        let doc = dir.join("a.doc");
        std::fs::write(&doc, [0xD0u8, 0xCF]).unwrap();
        assert!(reject_legacy_container(doc.to_str().unwrap()).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// ZIP 体积预检纯函数：单条目 / 累计 / 条目数三类上限各自命中对应哨兵；条目数先判；
    /// 饱和累加不 panic；生产上限与哨兵文本锁定。
    #[test]
    fn zip_entry_size_check_sentinels() {
        let limits = ZipBombLimits {
            entry: 100,
            total: 250,
            count: 3,
        };
        assert_eq!(
            check_zip_entry_sizes(3, [0, 100, 50].into_iter(), &limits),
            Ok(())
        );
        assert_eq!(
            check_zip_entry_sizes(1, [101].into_iter(), &limits),
            Err(ZipBombViolation::Entry)
        );
        assert_eq!(
            check_zip_entry_sizes(3, [100, 100, 51].into_iter(), &limits),
            Err(ZipBombViolation::Total)
        );
        assert_eq!(
            check_zip_entry_sizes(4, [1, 1, 1, 1].into_iter(), &limits),
            Err(ZipBombViolation::Entries)
        );
        // 条目数与体积同时超限：条目数哨兵优先（一次判决，不消费体积迭代器）
        assert_eq!(
            check_zip_entry_sizes(4, [1000; 4].into_iter(), &limits),
            Err(ZipBombViolation::Entries)
        );
        assert_eq!(
            check_zip_entry_sizes(0, std::iter::empty(), &limits),
            Ok(())
        );
        // 饱和累加：u64 极值不 panic，仍判累计超限
        let huge = ZipBombLimits {
            entry: u64::MAX,
            total: u64::MAX - 1,
            count: 10,
        };
        assert_eq!(
            check_zip_entry_sizes(2, [u64::MAX - 10, 20].into_iter(), &huge),
            Err(ZipBombViolation::Total)
        );
        assert_eq!(
            (
                ZIP_BOMB_LIMITS.entry,
                ZIP_BOMB_LIMITS.total,
                ZIP_BOMB_LIMITS.count
            ),
            (256 << 20, 512 << 20, 10_000)
        );
        assert_eq!(
            ZipBombViolation::Entry.to_string(),
            "OOXML_ZIP_BOMB_LIMIT:entry:256MiB"
        );
        assert_eq!(
            ZipBombViolation::Total.to_string(),
            "OOXML_ZIP_BOMB_LIMIT:total:512MiB"
        );
        assert_eq!(
            ZipBombViolation::Entries.to_string(),
            "OOXML_ZIP_BOMB_LIMIT:entries:10000"
        );

        // 文件级预检：非 ZIP / 截断归档不 panic，交由调用方出类型化错误；常规夹具通过；
        // 中央目录声明单条目 300MiB（ZIP64 扩展字段）→ entry 哨兵，数据区仅 4 字节从不被读取
        let dir = std::env::temp_dir().join(format!("ZiEdit-zipbomb-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let plain = dir.join("plain.txt");
        std::fs::write(&plain, b"not a zip").unwrap();
        assert_eq!(zip_bomb_precheck(plain.to_str().unwrap()), Ok(()));
        let ok = fixture(&[("a.xml", "<a/>"), ("b.xml", "<b/>")], "ok.xlsx");
        assert_eq!(zip_bomb_precheck(&ok), Ok(()));
        let bytes = std::fs::read(&ok).unwrap();
        let cut = dir.join("cut.xlsx");
        std::fs::write(&cut, &bytes[..bytes.len() / 2]).unwrap();
        assert_eq!(
            zip_bomb_precheck(cut.to_str().unwrap()),
            Ok(()),
            "截断归档不 panic"
        );
        let empty = dir.join("empty.xlsx");
        std::fs::write(&empty, []).unwrap();
        assert_eq!(zip_bomb_precheck(empty.to_str().unwrap()), Ok(()));
        let z64 = dir.join("z64.xlsx");
        std::fs::write(&z64, zip64_single_entry("xl/workbook.xml", 300 << 20)).unwrap();
        assert_eq!(
            zip_bomb_precheck(z64.to_str().unwrap()),
            Err("OOXML_ZIP_BOMB_LIMIT:entry:256MiB".into()),
            "ZIP64 声明体积按 u64 解析"
        );
        let z64_ok = dir.join("z64-ok.xlsx");
        std::fs::write(&z64_ok, zip64_single_entry("xl/workbook.xml", 10)).unwrap();
        assert_eq!(zip_bomb_precheck(z64_ok.to_str().unwrap()), Ok(()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 条目数上限先于内核物化中央目录：EOCD 声明的条目总数直接读自文件尾（含 ZIP64 记录），
    /// 且 `package()` 对 docx / pptx / ods 等全部包管线生效——10,001 个空条目的归档在解析
    /// 任何中央目录项之前即返回条目数哨兵。
    #[test]
    fn declared_entry_count_bounds_every_package_path() {
        let dir = std::env::temp_dir().join(format!("ZiEdit-zipcount-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let plain = dir.join("plain.txt");
        std::fs::write(&plain, b"not a zip").unwrap();
        let mut f = std::fs::File::open(&plain).unwrap();
        assert_eq!(declared_entry_count(&mut f), None);
        let two = fixture(&[("a.xml", "<a/>"), ("b.xml", "<b/>")], "count-two.zip");
        let mut f = std::fs::File::open(&two).unwrap();
        assert_eq!(declared_entry_count(&mut f), Some(2));
        let z64 = dir.join("z64.zip");
        std::fs::write(&z64, zip64_single_entry("xl/workbook.xml", 10)).unwrap();
        let mut f = std::fs::File::open(&z64).unwrap();
        assert_eq!(
            declared_entry_count(&mut f),
            Some(1),
            "ZIP64 记录的条目总数按 u64 解析"
        );

        let entries: Vec<(String, String)> = (0..=10_000)
            .map(|i| (format!("e{i}.xml"), "<a/>".to_string()))
            .collect();
        let refs: Vec<(&str, &str)> = entries
            .iter()
            .map(|(a, b)| (a.as_str(), b.as_str()))
            .collect();
        let many = fixture(&refs, "count-many.docx");
        assert_eq!(
            package(&many).err().unwrap(),
            "OOXML_ZIP_BOMB_LIMIT:entries:10000"
        );
        assert_eq!(
            docx::open(&many).err().unwrap(),
            "OOXML_ZIP_BOMB_LIMIT:entries:10000"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn bounded_reader_and_xml_stop_lying_zip_size() {
        use std::io::Write as _;

        // 1. BoundedReader 精确放行 limit、立即拦截 limit + 1
        let data = [b'a'; 16];
        let mut ok_reader = BoundedReader::new(&data[..], 16);
        let mut out = Vec::new();
        ok_reader.read_to_end(&mut out).unwrap();
        assert_eq!(out.len(), 16);
        assert_eq!(ok_reader.bytes_read(), 16);
        assert!(!ok_reader.exceeded());

        let mut over_reader = BoundedReader::new(&data[..], 15);
        let mut out = Vec::new();
        let err = over_reader.read_to_end(&mut out).unwrap_err();
        assert!(over_reader.exceeded());
        assert!(err.to_string().contains(BOUNDED_READER_LIMIT_ERR), "{err}");

        // 2. 谎报 ZIP 头未压缩体积（header 宣称 16B，实际 deflate 解出 > 4KiB）：
        //    xml() 必须通过真实流计数返回 OOXML_XML_LIMIT:<name>
        let dir = std::env::temp_dir().join(format!("ZiEdit-lying-xml-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("lying.zip");
        {
            let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            zip.start_file("doc.xml", opts).unwrap();
            let payload = format!("<root>{}</root>", "x".repeat(8192));
            zip.write_all(payload.as_bytes()).unwrap();
            zip.finish().unwrap();
        }
        // 把本地头与中央目录里 doc.xml 的声明未压缩体积改成 16 字节，绕过 entry.size()
        let mut raw = std::fs::read(&path).unwrap();
        let mut i = 0usize;
        while i + 4 <= raw.len() {
            let sig = u32::from_le_bytes([raw[i], raw[i + 1], raw[i + 2], raw[i + 3]]);
            let (size_off, name_len_off, name_off) = match sig {
                0x0201_4b50 => (24usize, 28usize, 46usize),
                0x0403_4b50 => (22usize, 26usize, 30usize),
                _ => {
                    i += 1;
                    continue;
                }
            };
            if i + name_len_off + 2 > raw.len() {
                break;
            }
            let nlen =
                u16::from_le_bytes([raw[i + name_len_off], raw[i + name_len_off + 1]]) as usize;
            if i + name_off + nlen > raw.len() {
                break;
            }
            if &raw[i + name_off..i + name_off + nlen] == b"doc.xml" {
                raw[i + size_off..i + size_off + 4].copy_from_slice(&16u32.to_le_bytes());
            }
            i += name_off + nlen;
        }
        std::fs::write(&path, raw).unwrap();

        let mut pkg = package(path.to_str().unwrap()).unwrap();
        let err = xml(&mut pkg, "doc.xml", 1024, |_| Ok(())).unwrap_err();
        assert_eq!(err, "OOXML_XML_LIMIT:doc.xml");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
