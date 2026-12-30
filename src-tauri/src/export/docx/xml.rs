use super::*;

pub(super) struct Xml {
    writer: Writer<Vec<u8>>,
}

impl Xml {
    pub(super) fn new() -> Self {
        let mut writer = Writer::new(Vec::new());
        writer
            .write_event(Event::Decl(BytesDecl::new(
                "1.0",
                Some("UTF-8"),
                Some("yes"),
            )))
            .expect("xml declaration");
        Self { writer }
    }

    pub(super) fn start(&mut self, name: &str, attrs: &[(&str, &str)]) {
        let mut element = BytesStart::new(name);
        for (key, value) in attrs {
            let clean = xml_clean(value);
            element.push_attribute((*key, clean.as_str()));
        }
        self.writer
            .write_event(Event::Start(element))
            .expect("xml start");
    }

    pub(super) fn empty(&mut self, name: &str, attrs: &[(&str, &str)]) {
        let mut element = BytesStart::new(name);
        for (key, value) in attrs {
            let clean = xml_clean(value);
            element.push_attribute((*key, clean.as_str()));
        }
        self.writer
            .write_event(Event::Empty(element))
            .expect("xml empty");
    }

    pub(super) fn end(&mut self, name: &str) {
        self.writer
            .write_event(Event::End(BytesEnd::new(name)))
            .expect("xml end");
    }

    pub(super) fn text(&mut self, text: &str) {
        let clean = xml_clean(text);
        self.writer
            .write_event(Event::Text(BytesText::new(&clean)))
            .expect("xml text");
    }

    pub(super) fn preserve_text(&mut self, text: &str) {
        self.start("w:t", &[("xml:space", "preserve")]);
        self.text(text);
        self.end("w:t");
    }

    pub(super) fn finish(self) -> Vec<u8> {
        self.writer.into_inner()
    }
}

/// XML 1.0 允许的字符集合：剔除控制字符，避免生成 Word 无法打开的包。
fn is_xml_char(character: char) -> bool {
    matches!(character, '\t' | '\n' | '\r')
        || (' '..='\u{D7FF}').contains(&character)
        || ('\u{E000}'..='\u{FFFD}').contains(&character)
        || character >= '\u{10000}'
}

fn xml_clean(value: &str) -> String {
    value
        .chars()
        .filter(|character| is_xml_char(*character))
        .collect()
}

#[derive(Default)]
pub(super) struct RelSet {
    pub(super) entries: Vec<(String, String, bool)>,
    hyperlinks: HashMap<String, String>,
    images: HashMap<String, (String, String, Arc<[u8]>)>,
    next_id: u32,
}

impl RelSet {
    pub(super) fn new() -> Self {
        Self {
            entries: Vec::new(),
            hyperlinks: HashMap::new(),
            images: HashMap::new(),
            next_id: 5,
        }
    }

    fn fresh_id(&mut self) -> String {
        let id = format!("rId{}", self.next_id);
        self.next_id += 1;
        id
    }

    pub(super) fn hyperlink(&mut self, url: &str) -> String {
        if let Some(id) = self.hyperlinks.get(url) {
            return id.clone();
        }
        let id = self.fresh_id();
        self.entries.push((id.clone(), url.to_string(), true));
        self.hyperlinks.insert(url.to_string(), id.clone());
        id
    }

    pub(super) fn image(&mut self, key: &str, bytes: &[u8], ext: &str) -> String {
        if let Some((id, _, _)) = self.images.get(key) {
            return id.clone();
        }
        let id = self.fresh_id();
        let name = format!("media/image{}.{ext}", self.images.len() + 1);
        self.entries.push((id.clone(), name.clone(), false));
        self.images.insert(
            key.to_string(),
            (id.clone(), name, Arc::<[u8]>::from(bytes)),
        );
        id
    }

    /// 文档正文内实际使用的图片部件：part 路径 + `Arc<[u8]>` 共享字节（零重复拷贝）
    pub(super) fn image_parts(&self) -> Vec<(String, Arc<[u8]>)> {
        let mut parts: Vec<(String, Arc<[u8]>)> = self
            .images
            .values()
            .map(|(_, target, bytes)| (format!("word/{target}"), Arc::clone(bytes)))
            .collect();
        parts.sort_by(|a, b| a.0.cmp(&b.0));
        parts
    }
}
