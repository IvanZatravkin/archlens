//! Comment-only code tags (`@feature`, `@topic`, and configured dimensions) extracted on request.
//! @feature code-tags-and-map-linking

mod attach;
mod gaps;
mod lex;
mod parse;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_extra;

pub use self::gaps::RESERVED_TAG_DIMENSIONS;
pub use self::parse::is_valid_tag_dimension;

use std::collections::{BTreeMap, BTreeSet, HashSet};

use archlens_engine::graph::limits::listed_files;
use archlens_types::graph::ProviderOutput;
use archlens_types::graph::attach::{Family, JoinKey};
use archlens_types::{EngineEntity, EngineLocation};
use serde_json::{Map, Value, json};

use self::attach::{AttachedTag, TargetKind};
use self::gaps::{
    filter_reserved_dimensions, report_missing_providers, report_provider_limits,
    report_uncaptured_sources,
};
use self::lex::TagLanguage;
use super::{Capture, Needs, Source, gap};

pub(super) const CODE_TAG: Family = Family {
    kind: "code-tag",
    provider: "code-tags",
    key: JoinKey::EntityId,
    link_roles: &[],
};

pub(super) const CODE_TAGS_BY_SYMBOL: Family = Family {
    kind: "code-tags-by-symbol",
    provider: "code-tags",
    key: JoinKey::EntityId,
    link_roles: &[],
};

pub(super) const CODE_TAGS_BY_FILE: Family = Family {
    kind: "code-tags-by-file",
    provider: "code-tags",
    key: JoinKey::File,
    link_roles: &[],
};

const ALL_FAMILIES: &[Family] = &[CODE_TAG, CODE_TAGS_BY_SYMBOL, CODE_TAGS_BY_FILE];

pub(super) const NEEDS: Needs = Needs {
    history: false,
    changes: false,
    measurements: false,
    code: true,
    on_request: true,
};

pub(super) const SOURCE: Source = Source {
    families: ALL_FAMILIES,
    collect,
};

#[derive(Default)]
struct DimBag {
    features: BTreeSet<String>,
    topics: BTreeSet<String>,
    custom: BTreeMap<String, BTreeSet<String>>,
    tag_count: u32,
}

impl DimBag {
    fn record(&mut self, dimension: &str, value: &str) {
        self.tag_count = self.tag_count.saturating_add(1);
        match dimension {
            "feature" => {
                self.features.insert(value.to_string());
            }
            "topic" => {
                self.topics.insert(value.to_string());
            }
            other => {
                self.custom
                    .entry(other.to_string())
                    .or_default()
                    .insert(value.to_string());
            }
        }
    }

    fn into_attrs(self, join_key: &str, language: &'static str) -> Map<String, Value> {
        let mut attrs = Map::new();
        attrs.insert("joinKey".into(), json!(join_key));
        attrs.insert("features".into(), json!(self.features));
        attrs.insert("topics".into(), json!(self.topics));
        attrs.insert("tagCount".into(), json!(self.tag_count));
        attrs.insert("language".into(), json!(language));
        for (dim, values) in self.custom {
            if !RESERVED_TAG_DIMENSIONS.contains(&dim.as_str()) {
                attrs.insert(dim, json!(values));
            }
        }
        attrs
    }
}

struct SymbolSummary {
    symbol: Option<String>,
    location: EngineLocation,
    language: &'static str,
    bag: DimBag,
}

struct FileSummary {
    language: &'static str,
    bag: DimBag,
    file_features: BTreeSet<String>,
    file_topics: BTreeSet<String>,
    tagged_declarations: BTreeSet<String>,
}

struct Accumulator<'a> {
    code_ids: HashSet<&'a str>,
    known_files: HashSet<&'a str>,
    seen_ids: HashSet<String>,
    by_symbol: BTreeMap<String, SymbolSummary>,
    by_file: BTreeMap<String, FileSummary>,
    output: ProviderOutput,
}

impl Accumulator<'_> {
    fn record_file(&mut self, file: &str, language: &'static str, rows: Vec<AttachedTag>) {
        let track_file = self.known_files.contains(file);
        for item in rows {
            let key = item
                .join_key
                .as_deref()
                .filter(|k| self.code_ids.contains(k));
            let row_id = unique_tag_id(file, &item, &self.code_ids, &mut self.seen_ids);
            let mut attrs = Map::new();
            attrs.insert("dimension".into(), json!(item.tag.dimension));
            attrs.insert("value".into(), json!(item.tag.value));
            attrs.insert("targetKind".into(), json!(item.target_kind.as_str()));
            attrs.insert("language".into(), json!(language));
            attrs.insert("tagLine".into(), json!(item.tag.tag_line));
            if let Some(ref sym) = item.symbol {
                attrs.insert("symbol".into(), json!(sym));
            }
            if let Some(exported) = item.exported {
                attrs.insert("exported".into(), json!(exported));
            }
            if let Some(k) = key {
                attrs.insert("joinKey".into(), json!(k));
            }
            let name = item.symbol.clone().unwrap_or_else(|| file.to_string());
            let ent = ext_entity(row_id, CODE_TAG, Some(name), item.location.clone(), attrs);
            self.output.entities.push(ent);

            let is_decl = matches!(
                item.target_kind,
                TargetKind::Declaration | TargetKind::Member
            );
            if is_decl && let Some(k) = key {
                let sym = self
                    .by_symbol
                    .entry(k.to_string())
                    .or_insert_with(|| SymbolSummary {
                        symbol: item.symbol.clone(),
                        location: item.location.clone(),
                        language,
                        bag: DimBag::default(),
                    });
                sym.bag.record(&item.tag.dimension, &item.tag.value);
            }
            if track_file {
                let fs = self
                    .by_file
                    .entry(file.to_string())
                    .or_insert_with(|| FileSummary {
                        language,
                        bag: DimBag::default(),
                        file_features: BTreeSet::new(),
                        file_topics: BTreeSet::new(),
                        tagged_declarations: BTreeSet::new(),
                    });
                fs.bag.record(&item.tag.dimension, &item.tag.value);
                if item.target_kind == TargetKind::File {
                    if item.tag.dimension == "feature" {
                        fs.file_features.insert(item.tag.value.clone());
                    } else if item.tag.dimension == "topic" {
                        fs.file_topics.insert(item.tag.value.clone());
                    }
                }
                if is_decl && let Some(k) = key {
                    fs.tagged_declarations.insert(k.to_string());
                }
            }
        }
    }

    fn finish(mut self) -> ProviderOutput {
        for (join_key, summary) in self.by_symbol {
            let attrs = summary.bag.into_attrs(&join_key, summary.language);
            let id = format!("code-tags-by-symbol:{join_key}");
            let ent = ext_entity(
                id,
                CODE_TAGS_BY_SYMBOL,
                summary.symbol,
                summary.location,
                attrs,
            );
            self.output.entities.push(ent);
        }
        for (file, summary) in self.by_file {
            let mut attrs = summary.bag.into_attrs(&file, summary.language);
            attrs.insert("fileFeatures".into(), json!(summary.file_features));
            attrs.insert("fileTopics".into(), json!(summary.file_topics));
            attrs.insert(
                "taggedDeclarations".into(),
                json!(summary.tagged_declarations.len() as u32),
            );
            let loc = EngineLocation {
                file: file.clone(),
                line: 1,
                column: 1,
                end_line: None,
                end_column: None,
            };
            let id = format!("code-tags-by-file:{file}");
            let ent = ext_entity(id, CODE_TAGS_BY_FILE, Some(file), loc, attrs);
            self.output.entities.push(ent);
        }
        self.output
    }
}

fn collect(capture: &Capture<'_>) -> Result<Option<ProviderOutput>, String> {
    if capture.head.files.is_empty() && capture.head.uncaptured.is_empty() {
        return Ok(None);
    }
    let mut output = ProviderOutput {
        provider: CODE_TAG.provider.into(),
        ..ProviderOutput::default()
    };
    for family in ALL_FAMILIES {
        output.collected.insert(family.kind.into());
    }
    let filtered_dims = filter_reserved_dimensions(
        capture.inputs.extra.and_then(|e| e.tag_dimensions),
        &mut output,
    );
    let dims = parse::allowed_dimensions(filtered_dims.as_deref());
    let file_index = attach::build_file_index(capture.code.iter().flat_map(|p| &p.entities));
    let code_ids: HashSet<&str> = capture
        .code
        .iter()
        .flat_map(|p| &p.entities)
        .map(|e| e.id.as_str())
        .collect();
    let known_files: HashSet<&str> = listed_files(capture.head).into_iter().collect();

    report_uncaptured_sources(capture, &mut output);

    let (mut saw_ts, mut saw_rs, mut saw_wgsl) = (false, false, false);
    let mut acc = Accumulator {
        code_ids,
        known_files,
        seen_ids: HashSet::new(),
        by_symbol: BTreeMap::new(),
        by_file: BTreeMap::new(),
        output,
    };

    for (file, source) in &capture.head.files {
        let Some(language) = lex::language_for_path(file) else {
            continue;
        };
        match language {
            TagLanguage::TypeScript => saw_ts = true,
            TagLanguage::Rust => saw_rs = true,
            TagLanguage::Wgsl => saw_wgsl = true,
        }
        if !source.contains('@') || (!source.contains("//") && !source.contains("/*")) {
            continue;
        }
        let lexed = match lex::lex_file_for(file, language, source) {
            Ok(lexed) => lexed,
            Err(detail) => {
                gap(&mut acc.output, ALL_FAMILIES, Some(file), None, detail);
                continue;
            }
        };
        let mut parsed_tags = Vec::new();
        for block in &lexed.blocks {
            let parsed = parse::parse_block(block, lexed.language, &dims);
            for err in parsed.errors {
                let detail = format!(
                    "Malformed @{} tag at {file}:{}: {}",
                    err.dimension, err.tag_line, err.detail
                );
                gap(&mut acc.output, ALL_FAMILIES, Some(file), None, detail);
            }
            parsed_tags.extend(parsed.tags);
        }
        if parsed_tags.is_empty() {
            continue;
        }
        let attached = attach::attach_tags(
            file,
            source,
            &lexed,
            parsed_tags,
            file_index.get(file.as_str()),
        );
        for (_, detail) in attached.unattached_details {
            gap(&mut acc.output, ALL_FAMILIES, Some(file), None, detail);
        }
        acc.record_file(file, lexed.language.as_str(), attached.attached);
    }

    report_missing_providers(capture, (saw_ts, saw_rs, saw_wgsl), &mut acc.output);
    report_provider_limits(capture, (saw_ts, saw_rs, saw_wgsl), &mut acc.output);
    Ok(Some(acc.finish()))
}

fn unique_tag_id(
    file: &str,
    item: &AttachedTag,
    code_ids: &HashSet<&str>,
    seen_ids: &mut HashSet<String>,
) -> String {
    let base = format!(
        "code-tag:{file}:{}:{}:{}",
        item.tag.tag_line, item.tag.dimension, item.tag.value
    );
    if !code_ids.contains(base.as_str()) && seen_ids.insert(base.clone()) {
        return base;
    }
    let mut dup_idx = 1usize;
    loop {
        let candidate = format!("{base}:{dup_idx}");
        if !code_ids.contains(candidate.as_str()) && seen_ids.insert(candidate.clone()) {
            return candidate;
        }
        dup_idx += 1;
    }
}

fn ext_entity(
    id: String,
    family: Family,
    name: Option<String>,
    location: EngineLocation,
    attrs: Map<String, Value>,
) -> EngineEntity {
    EngineEntity {
        id,
        provider: family.provider.into(),
        kind: "extension".into(),
        subkind: Some(family.kind.into()),
        name,
        qualified_name: None,
        exported: None,
        location,
        certainty: "syntax".into(),
        text: None,
        attrs: Some(Value::Object(attrs)),
    }
}
