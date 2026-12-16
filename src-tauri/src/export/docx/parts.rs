use super::*;

pub(super) fn styles_xml() -> Vec<u8> {
    let mut xml = Xml::new();
    xml.start("w:styles", &[("xmlns:w", W_NS)]);
    xml.start("w:docDefaults", &[]);
    xml.start("w:rPrDefault", &[]);
    xml.start("w:rPr", &[]);
    xml.empty(
        "w:rFonts",
        &[
            ("w:ascii", "Microsoft YaHei"),
            ("w:hAnsi", "Microsoft YaHei"),
            ("w:eastAsia", "Microsoft YaHei"),
            ("w:cs", "Microsoft YaHei"),
        ],
    );
    xml.empty("w:sz", &[("w:val", "22")]);
    xml.empty("w:szCs", &[("w:val", "22")]);
    xml.end("w:rPr");
    xml.end("w:rPrDefault");
    xml.start("w:pPrDefault", &[]);
    xml.start("w:pPr", &[]);
    xml.empty(
        "w:spacing",
        &[
            ("w:after", "120"),
            ("w:line", "276"),
            ("w:lineRule", "auto"),
        ],
    );
    xml.end("w:pPr");
    xml.end("w:pPrDefault");
    xml.end("w:docDefaults");

    xml.start(
        "w:style",
        &[
            ("w:type", "paragraph"),
            ("w:default", "1"),
            ("w:styleId", "Normal"),
        ],
    );
    xml.empty("w:name", &[("w:val", "Normal")]);
    xml.empty("w:qFormat", &[]);
    xml.end("w:style");

    let headings = [
        (1, 36, 0),
        (2, 32, 1),
        (3, 28, 2),
        (4, 26, 3),
        (5, 24, 4),
        (6, 22, 5),
    ];
    for (level, size, outline) in headings {
        let style = format!("Heading{level}");
        let name = format!("heading {level}");
        let outline = outline.to_string();
        let size = size.to_string();
        xml.start("w:style", &[("w:type", "paragraph"), ("w:styleId", &style)]);
        xml.empty("w:name", &[("w:val", &name)]);
        xml.empty("w:basedOn", &[("w:val", "Normal")]);
        xml.empty("w:next", &[("w:val", "Normal")]);
        xml.empty("w:qFormat", &[]);
        xml.start("w:pPr", &[]);
        xml.empty("w:keepNext", &[]);
        xml.empty("w:spacing", &[("w:before", "240"), ("w:after", "120")]);
        xml.empty("w:outlineLvl", &[("w:val", &outline)]);
        xml.end("w:pPr");
        xml.start("w:rPr", &[]);
        xml.empty("w:b", &[]);
        xml.empty("w:sz", &[("w:val", &size)]);
        xml.empty("w:szCs", &[("w:val", &size)]);
        xml.end("w:rPr");
        xml.end("w:style");
    }

    xml.start(
        "w:style",
        &[("w:type", "paragraph"), ("w:styleId", "Title")],
    );
    xml.empty("w:name", &[("w:val", "Title")]);
    xml.empty("w:basedOn", &[("w:val", "Normal")]);
    xml.empty("w:qFormat", &[]);
    xml.start("w:pPr", &[]);
    xml.empty("w:spacing", &[("w:after", "240")]);
    xml.empty("w:jc", &[("w:val", "center")]);
    xml.end("w:pPr");
    xml.start("w:rPr", &[]);
    xml.empty("w:b", &[]);
    xml.empty("w:sz", &[("w:val", "40")]);
    xml.empty("w:szCs", &[("w:val", "40")]);
    xml.end("w:rPr");
    xml.end("w:style");

    xml.start("w:style", &[("w:type", "paragraph"), ("w:styleId", "Code")]);
    xml.empty("w:name", &[("w:val", "Code")]);
    xml.empty("w:basedOn", &[("w:val", "Normal")]);
    xml.empty("w:qFormat", &[]);
    xml.start("w:pPr", &[]);
    xml.empty(
        "w:shd",
        &[
            ("w:val", "clear"),
            ("w:color", "auto"),
            ("w:fill", "F6F8FA"),
        ],
    );
    xml.empty(
        "w:spacing",
        &[("w:before", "80"), ("w:after", "80"), ("w:line", "240")],
    );
    xml.empty("w:ind", &[("w:left", "120"), ("w:right", "120")]);
    xml.end("w:pPr");
    xml.start("w:rPr", &[]);
    xml.empty(
        "w:rFonts",
        &[
            ("w:ascii", "Consolas"),
            ("w:hAnsi", "Consolas"),
            ("w:eastAsia", "Microsoft YaHei"),
            ("w:cs", "Consolas"),
        ],
    );
    xml.empty("w:sz", &[("w:val", "20")]);
    xml.end("w:rPr");
    xml.end("w:style");

    xml.start(
        "w:style",
        &[("w:type", "paragraph"), ("w:styleId", "Quote")],
    );
    xml.empty("w:name", &[("w:val", "Quote")]);
    xml.empty("w:basedOn", &[("w:val", "Normal")]);
    xml.start("w:pPr", &[]);
    xml.start("w:pBdr", &[]);
    xml.empty(
        "w:left",
        &[
            ("w:val", "single"),
            ("w:sz", "18"),
            ("w:space", "8"),
            ("w:color", "CCCCCC"),
        ],
    );
    xml.end("w:pBdr");
    xml.empty("w:ind", &[("w:left", "360")]);
    xml.end("w:pPr");
    xml.start("w:rPr", &[]);
    xml.empty("w:i", &[]);
    xml.empty("w:color", &[("w:val", "555555")]);
    xml.end("w:rPr");
    xml.end("w:style");

    xml.start(
        "w:style",
        &[("w:type", "paragraph"), ("w:styleId", "ListParagraph")],
    );
    xml.empty("w:name", &[("w:val", "List Paragraph")]);
    xml.empty("w:basedOn", &[("w:val", "Normal")]);
    xml.empty("w:qFormat", &[]);
    xml.end("w:style");

    xml.start(
        "w:style",
        &[("w:type", "paragraph"), ("w:styleId", "Caption")],
    );
    xml.empty("w:name", &[("w:val", "Caption")]);
    xml.empty("w:basedOn", &[("w:val", "Normal")]);
    xml.empty("w:qFormat", &[]);
    xml.start("w:rPr", &[]);
    xml.empty("w:i", &[]);
    xml.empty("w:sz", &[("w:val", "18")]);
    xml.end("w:rPr");
    xml.end("w:style");

    xml.start(
        "w:style",
        &[("w:type", "character"), ("w:styleId", "FootnoteReference")],
    );
    xml.empty("w:name", &[("w:val", "footnote reference")]);
    xml.start("w:rPr", &[]);
    xml.empty("w:vertAlign", &[("w:val", "superscript")]);
    xml.end("w:rPr");
    xml.end("w:style");

    xml.end("w:styles");
    xml.finish()
}

pub(super) fn numbering_xml(numbering: &[(u32, u8, u32)]) -> Vec<u8> {
    let mut xml = Xml::new();
    xml.start("w:numbering", &[("xmlns:w", W_NS)]);

    xml.start("w:abstractNum", &[("w:abstractNumId", "1")]);
    xml.empty("w:multiLevelType", &[("w:val", "hybridMultilevel")]);
    for level in 0..9 {
        let level_text = level.to_string();
        let left = (720 + level * 360).to_string();
        let bullet = match level % 3 {
            0 => "•",
            1 => "○",
            _ => "▪",
        };
        xml.start("w:lvl", &[("w:ilvl", &level_text)]);
        xml.empty("w:start", &[("w:val", "1")]);
        xml.empty("w:numFmt", &[("w:val", "bullet")]);
        xml.empty("w:lvlText", &[("w:val", bullet)]);
        xml.empty("w:lvlJc", &[("w:val", "left")]);
        xml.start("w:pPr", &[]);
        xml.empty("w:ind", &[("w:left", &left), ("w:hanging", "360")]);
        xml.end("w:pPr");
        xml.start("w:rPr", &[]);
        xml.empty(
            "w:rFonts",
            &[
                ("w:ascii", "Segoe UI Symbol"),
                ("w:hAnsi", "Segoe UI Symbol"),
                ("w:hint", "default"),
            ],
        );
        xml.end("w:rPr");
        xml.end("w:lvl");
    }
    xml.end("w:abstractNum");

    xml.start("w:abstractNum", &[("w:abstractNumId", "2")]);
    xml.empty("w:multiLevelType", &[("w:val", "hybridMultilevel")]);
    for level in 0..9 {
        let level_text = level.to_string();
        let left = (720 + level * 360).to_string();
        let mut pattern = String::new();
        for depth in 0..=level {
            pattern.push_str(&format!("%{}", depth + 1));
            pattern.push('.');
        }
        xml.start("w:lvl", &[("w:ilvl", &level_text)]);
        xml.empty("w:start", &[("w:val", "1")]);
        xml.empty("w:numFmt", &[("w:val", "decimal")]);
        xml.empty("w:lvlText", &[("w:val", &pattern)]);
        xml.empty("w:lvlJc", &[("w:val", "left")]);
        xml.start("w:pPr", &[]);
        xml.empty("w:ind", &[("w:left", &left), ("w:hanging", "360")]);
        xml.end("w:pPr");
        xml.end("w:lvl");
    }
    xml.end("w:abstractNum");

    for (num_id, abstract_id, start) in numbering {
        let num_id_text = num_id.to_string();
        let abstract_text = abstract_id.to_string();
        let start_text = start.to_string();
        xml.start("w:num", &[("w:numId", &num_id_text)]);
        xml.empty("w:abstractNumId", &[("w:val", &abstract_text)]);
        xml.start("w:lvlOverride", &[("w:ilvl", "0")]);
        xml.empty("w:startOverride", &[("w:val", &start_text)]);
        xml.end("w:lvlOverride");
        xml.end("w:num");
    }
    xml.end("w:numbering");
    xml.finish()
}

pub(super) fn settings_xml() -> Vec<u8> {
    let mut xml = Xml::new();
    xml.start("w:settings", &[("xmlns:w", W_NS)]);
    xml.start("w:footnotePr", &[]);
    xml.empty("w:footnote", &[("w:id", "-1")]);
    xml.empty("w:footnote", &[("w:id", "0")]);
    xml.end("w:footnotePr");
    xml.start("w:compat", &[]);
    xml.empty(
        "w:compatSetting",
        &[
            ("w:name", "compatibilityMode"),
            ("w:uri", "http://schemas.microsoft.com/office/word"),
            ("w:val", "15"),
        ],
    );
    xml.end("w:compat");
    xml.end("w:settings");
    xml.finish()
}

pub(super) fn content_types_xml() -> Vec<u8> {
    let mut xml = Xml::new();
    xml.start(
        "Types",
        &[(
            "xmlns",
            "http://schemas.openxmlformats.org/package/2006/content-types",
        )],
    );
    xml.empty(
        "Default",
        &[
            ("Extension", "rels"),
            (
                "ContentType",
                "application/vnd.openxmlformats-package.relationships+xml",
            ),
        ],
    );
    xml.empty(
        "Default",
        &[("Extension", "xml"), ("ContentType", "application/xml")],
    );
    xml.empty(
        "Default",
        &[("Extension", "png"), ("ContentType", "image/png")],
    );
    xml.empty(
        "Default",
        &[("Extension", "jpg"), ("ContentType", "image/jpeg")],
    );
    for (part, content_type) in [
        (
            "/docProps/core.xml",
            "application/vnd.openxmlformats-package.core-properties+xml",
        ),
        (
            "/word/document.xml",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
        ),
        (
            "/word/styles.xml",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
        ),
        (
            "/word/numbering.xml",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml",
        ),
        (
            "/word/footnotes.xml",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml",
        ),
        (
            "/word/settings.xml",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml",
        ),
    ] {
        xml.empty(
            "Override",
            &[("PartName", part), ("ContentType", content_type)],
        );
    }
    xml.end("Types");
    xml.finish()
}

pub(super) fn package_rels_xml() -> Vec<u8> {
    let mut xml = Xml::new();
    xml.start("Relationships", &[("xmlns", PKG_REL_NS)]);
    xml.empty(
        "Relationship",
        &[
            ("Id", "rId1"),
            (
                "Type",
                "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument",
            ),
            ("Target", "word/document.xml"),
        ],
    );
    xml.empty(
        "Relationship",
        &[
            ("Id", "rId2"),
            (
                "Type",
                "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties",
            ),
            ("Target", "docProps/core.xml"),
        ],
    );
    xml.end("Relationships");
    xml.finish()
}

pub(super) fn core_properties_xml(title: &str) -> Vec<u8> {
    let mut xml = Xml::new();
    xml.start(
        "cp:coreProperties",
        &[
            (
                "xmlns:cp",
                "http://schemas.openxmlformats.org/package/2006/metadata/core-properties",
            ),
            ("xmlns:dc", "http://purl.org/dc/elements/1.1/"),
            ("xmlns:dcterms", "http://purl.org/dc/terms/"),
            ("xmlns:dcmitype", "http://purl.org/dc/dcmitype/"),
            ("xmlns:xsi", "http://www.w3.org/2001/XMLSchema-instance"),
        ],
    );
    xml.start("dc:title", &[]);
    xml.text(title);
    xml.end("dc:title");
    xml.end("cp:coreProperties");
    xml.finish()
}

pub(super) fn document_rels_xml(rels: &RelSet) -> Vec<u8> {
    let mut xml = Xml::new();
    xml.start("Relationships", &[("xmlns", PKG_REL_NS)]);
    for (id, kind, target) in [
        (
            "rId1",
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles",
            "styles.xml",
        ),
        (
            "rId2",
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering",
            "numbering.xml",
        ),
        (
            "rId3",
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes",
            "footnotes.xml",
        ),
        (
            "rId4",
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings",
            "settings.xml",
        ),
    ] {
        xml.empty(
            "Relationship",
            &[
                ("Id", id),
                ("Type", kind),
                ("Target", target),
                ("TargetMode", "Internal"),
            ],
        );
    }
    for (id, target, external) in &rels.entries {
        let relationship_type = if *external {
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink"
        } else {
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"
        };
        let target_mode = if *external { "External" } else { "Internal" };
        xml.empty(
            "Relationship",
            &[
                ("Id", id),
                ("Type", relationship_type),
                ("Target", target),
                ("TargetMode", target_mode),
            ],
        );
    }
    xml.end("Relationships");
    xml.finish()
}

pub(super) fn zip_add(
    zip: &mut zip::ZipWriter<std::io::Cursor<Vec<u8>>>,
    name: &str,
    bytes: &[u8],
) -> Result<(), String> {
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated)
        .unix_permissions(0o644);
    zip.start_file(name, options)
        .map_err(|e| format!("EXPORT_IO:zip:{e}"))?;
    zip.write_all(bytes)
        .map_err(|e| format!("EXPORT_IO:zip:{e}"))
}
