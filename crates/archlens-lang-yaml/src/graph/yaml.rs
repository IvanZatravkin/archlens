//! arch-engine `yaml`: the keys and sequence items of each file's first document, as
//! declarations.
//!
//! Positions follow yaml 2.9.1 ranges, which libyaml's event marks do not give directly: a block
//! collection ends with the line of its last content, and an empty value sits after its `:` or
//! `-`. libyaml stops at the first syntax error and words it differently.

use std::collections::{BTreeMap, BTreeSet};

use archlens_types::EngineSnapshot;
use archlens_types::ts_types::{EngineEntity, EngineLimit, EngineRelation};

use archlens_engine::graph::limits::{
    captured_matching, excluded_directories, limit, location, universe_of,
};
use archlens_types::graph::{Provider, ProviderError, ProviderOutput};
use archlens_yaml::pretty_error;

mod compose;
mod events;

use compose::compose;
use events::Key;

/// Deeper documents would exhaust the stack of the walk.
const MAX_DEPTH: usize = 512;

// @topic yaml-parsing
#[derive(Default)]
pub struct YamlProvider;

impl YamlProvider {
    pub fn new() -> Self {
        Self
    }
}

impl Provider for YamlProvider {
    fn name(&self) -> &str {
        "yaml"
    }

    fn source_globs(&self) -> Vec<String> {
        vec!["**/*.yaml".into(), "**/*.yml".into()]
    }

    fn excluded_directories(&self) -> Vec<String> {
        excluded_directories()
    }

    fn sources(&self, snapshot: &EngineSnapshot) -> Vec<String> {
        universe_of(snapshot, &self.source_globs())
    }

    fn collect(&mut self, snapshot: &EngineSnapshot) -> Result<ProviderOutput, ProviderError> {
        let mut output = ProviderOutput {
            provider: "yaml".into(),
            collected: BTreeSet::from(["module".to_string(), "declaration".to_string()]),
            universe: self.sources(snapshot),
            source_globs: self.source_globs(),
            excluded_directories: self.excluded_directories(),
            limit_families: BTreeMap::new(),
            ..ProviderOutput::default()
        };
        for file in captured_matching(snapshot, &self.source_globs()) {
            if let Some(source) = snapshot.files.get(&file) {
                collect_file(&file, source, &mut output);
            }
        }
        Ok(output)
    }
}

enum Kind {
    Scalar { value: String, plain: bool },
    Alias,
    Seq(Vec<Node>),
    Map(Vec<(Node, Node)>),
}

/// `range[0]` and `range[1]` as byte offsets.
struct Node {
    kind: Kind,
    start: usize,
    end: usize,
}

impl Node {
    fn is_empty_scalar(&self) -> bool {
        matches!(&self.kind, Kind::Scalar { value, plain: true } if value.is_empty())
            && self.start == self.end
    }
}

/// The text with the offsets libyaml's line and column marks stand for.
struct Source<'a> {
    text: &'a str,
    line_starts: Vec<usize>,
}

impl<'a> Source<'a> {
    fn new(text: &'a str) -> Self {
        let breaks = text.match_indices('\n').map(|(at, _)| at + 1);
        Self {
            text,
            line_starts: std::iter::once(0).chain(breaks).collect(),
        }
    }

    /// Of a 0-based line and a column counted in characters.
    fn offset(&self, line: usize, column: usize) -> usize {
        let Some(&(mut start)) = self.line_starts.get(line) else {
            return self.text.len();
        };
        // libyaml is not fed the byte order mark, which yaml counts as a column.
        if line == 0 && self.text.starts_with('\u{feff}') {
            start += '\u{feff}'.len_utf8();
        }
        self.text[start..]
            .char_indices()
            .nth(column)
            .map_or(self.text.len(), |(at, _)| start + at)
    }

    /// 1-based line and 1-based UTF-16 column.
    fn position(&self, offset: usize) -> (u32, u32) {
        let line = self.line_starts.partition_point(|&start| start <= offset);
        let column = self.text[self.line_starts[line - 1]..offset]
            .encode_utf16()
            .count();
        (line as u32, column as u32 + 1)
    }

    /// Past the break that ends the line `offset` is on, unless one was just passed.
    fn line_after(&self, offset: usize) -> usize {
        if offset > 0 && self.text.as_bytes()[offset - 1] == b'\n' {
            return offset;
        }
        self.text[offset..]
            .find('\n')
            .map_or(self.text.len(), |at| offset + at + 1)
    }

    fn skip_blanks(&self, mut offset: usize) -> usize {
        while matches!(self.text.as_bytes().get(offset), Some(b' ' | b'\t')) {
            offset += 1;
        }
        offset
    }

    /// Where an empty value sits: after the indicator that follows `from`.
    fn after_indicator(&self, from: usize, indicator: u8) -> usize {
        let bytes = self.text.as_bytes();
        let mut at = from;
        while let Some(&byte) = bytes.get(at) {
            match byte {
                b' ' | b'\t' | b'\r' | b'\n' => at += 1,
                b'#' => at = self.line_after(at),
                _ if byte == indicator => return self.skip_blanks(at + 1),
                _ => break,
            }
        }
        from
    }

    fn located(&self, message: &str, offset: usize) -> String {
        let (line, column) = self.position(offset);
        pretty_error(self.text, line as usize, column as usize, message, 1)
    }
}

#[derive(Default)]
struct Stream {
    first: Option<Node>,
    documents: usize,
    errors: Vec<String>,
}

fn file_limit(file: &str, line: u32, kind: &str, detail: String) -> EngineLimit {
    let mut found = limit("yaml", kind, detail);
    found.location = Some(location(file, line, 0));
    found
}

struct Walk<'a> {
    file: &'a str,
    source: Source<'a>,
    entities: Vec<EngineEntity>,
    relations: Vec<EngineRelation>,
    /// The line, where there is one, and the reason.
    unknown: Vec<(u32, String)>,
}

impl Walk<'_> {
    fn unknown_at(&mut self, offset: usize, detail: String) {
        let (line, _) = self.source.position(offset);
        self.unknown.push((line, detail));
    }

    fn declare(
        &mut self,
        subkind: &str,
        name: &str,
        qualified_name: &str,
        (start, mut end): (usize, usize),
        parent: &str,
    ) -> String {
        for line_break in *b"\n\r" {
            if end > start && self.source.text.as_bytes()[end - 1] == line_break {
                end -= 1;
            }
        }
        let (line, column) = self.source.position(start);
        let (end_line, end_column) = self.source.position(end);
        let mut at = location(self.file, line, column);
        at.end_line = Some(end_line);
        at.end_column = Some(end_column);
        let id = format!(
            "yaml:declaration:{}#{qualified_name}@{line}:{column}",
            self.file
        );
        self.entities.push(EngineEntity {
            id: id.clone(),
            kind: "declaration".into(),
            subkind: Some(subkind.into()),
            provider: "yaml".into(),
            name: Some(name.into()),
            qualified_name: Some(qualified_name.into()),
            exported: None,
            location: at.clone(),
            certainty: "syntax".into(),
            text: None,
            attrs: None,
        });
        self.relations.push(EngineRelation {
            kind: "contains".into(),
            from: parent.into(),
            to: Some(id.clone()),
            to_text: None,
            external: None,
            site: None,
            provider: "yaml".into(),
            location: at,
            certainty: "syntax".into(),
            resolved: true,
            attrs: None,
        });
        id
    }

    fn walk(&mut self, node: &Node, prefix: &str, parent: &str) {
        let join = |segment: &str| {
            if prefix.is_empty() {
                segment.to_string()
            } else {
                format!("{prefix}.{segment}")
            }
        };
        match &node.kind {
            Kind::Scalar { .. } => {}
            Kind::Alias => {
                let detail = format!("YAML alias at {} is not expanded", self.file);
                self.unknown_at(node.start, detail);
            }
            Kind::Map(pairs) => {
                for (key, value) in pairs {
                    let Kind::Scalar { value: raw, plain } = &key.kind else {
                        let detail = "complex YAML key and its value are not collected";
                        self.unknown.push((0, detail.into()));
                        continue;
                    };
                    let name = Key::resolve(raw.clone(), *plain).text();
                    if name == "<<" {
                        let detail = "YAML merge key and its merged paths are not collected";
                        self.unknown_at(key.start, detail.into());
                        continue;
                    }
                    if name.contains('.') {
                        let detail = format!(
                            "dotted YAML key '{name}' and its nested paths are not collected"
                        );
                        self.unknown_at(key.start, detail);
                        continue;
                    }
                    let qualified = join(&name);
                    let range = (key.start, value.end);
                    let id = self.declare("yaml-key", &name, &qualified, range, parent);
                    self.walk(value, &qualified, &id);
                }
            }
            Kind::Seq(items) => {
                for (index, item) in items.iter().enumerate() {
                    let segment = index.to_string();
                    let qualified = join(&segment);
                    let range = (item.start, item.end);
                    let id = self.declare("yaml-item", &segment, &qualified, range, parent);
                    self.walk(item, &qualified, &id);
                }
            }
        }
    }
}

fn collect_file(file: &str, text: &str, output: &mut ProviderOutput) {
    let source = Source::new(text);
    let stream = compose(&source);
    let module = format!("yaml:module:{file}#<module>@1:1");
    let mut walk = Walk {
        file,
        source,
        entities: vec![EngineEntity {
            id: module.clone(),
            kind: "module".into(),
            subkind: Some("source".into()),
            provider: "yaml".into(),
            name: Some(file.rsplit('/').next().unwrap_or(file).into()),
            qualified_name: Some(file.into()),
            exported: None,
            location: location(file, 1, 1),
            certainty: "syntax".into(),
            text: None,
            attrs: None,
        }],
        relations: Vec::new(),
        unknown: Vec::new(),
    };
    if let Some(root) = &stream.first {
        walk.walk(root, "", &module);
    }
    let mut unknown: Vec<(u32, &str, String)> = stream
        .errors
        .into_iter()
        .map(|detail| (0, "parse-error", detail))
        .collect();
    unknown.extend(
        walk.unknown
            .into_iter()
            .map(|(line, detail)| (line, "not-collected", detail)),
    );
    if stream.documents > 1 {
        let detail = "multiple YAML documents are not collected beyond the first document";
        unknown.push((0, "not-collected", detail.into()));
    }
    for (line, kind, detail) in unknown {
        output
            .limit_families
            .insert(output.limits.len(), vec!["declaration".into()]);
        output.limits.push(file_limit(file, line, kind, detail));
    }
    output.entities.extend(walk.entities);
    output.relations.extend(walk.relations);
}

#[cfg(test)]
mod tests;
