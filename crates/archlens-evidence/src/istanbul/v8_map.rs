//! Script URL and source-map resolution for V8 coverage.

use std::collections::{HashMap, HashSet};

use archlens_core::connectors::model::ConnectorResult;
use archlens_core::connectors::runtime::{
    DecodedSourceMapSegment, ParsedRuntimeBundle, ParsedSourceMap, RuntimeInputFacts,
    resolve_source_map_location,
};
use archlens_runtime::runtime::facts::{
    BundleUrl, SourceResolution, match_script_url, resolve_original_source,
};
use archlens_types::EngineEntity;
use archlens_types::graph::ProviderOutput;
use indexmap::IndexSet;

#[cfg(test)]
mod tests;

use super::super::{Capture, gap};
use super::SOURCE;
use super::v8_line_table::LineTable;

pub(super) struct BundleRef<'a>(pub(super) &'a ParsedRuntimeBundle);
impl BundleUrl for BundleRef<'_> {
    fn url(&self) -> &str {
        self.0.url()
    }
}

pub(super) enum ScriptSource<'a> {
    Mapped {
        bundle_path: &'a str,
        text: &'a str,
        map: &'a ParsedSourceMap,
    },
    Direct {
        file: String,
        text: &'a str,
    },
}

pub(super) struct V8Context<'a> {
    pub(super) capture: &'a Capture<'a>,
    pub(super) facts: &'a RuntimeInputFacts,
    pub(super) reversed: Vec<BundleRef<'a>>,
    pub(super) known: IndexSet<String>,
    pub(super) functions: HashMap<&'a str, Vec<&'a EngineEntity>>,
    pub(super) mismatched: HashSet<&'a str>,
    pub(super) invalid_files: HashSet<String>,
    reported_gaps: HashSet<String>,
    pub(super) line_tables: HashMap<String, LineTable>,
    resolved_sources: HashMap<(usize, String), Option<String>>,
}

impl<'a> V8Context<'a> {
    pub(super) fn new(
        capture: &'a Capture<'a>,
        input: &'a ConnectorResult<RuntimeInputFacts>,
        facts: &'a RuntimeInputFacts,
    ) -> Self {
        let known = capture
            .head
            .inventory
            .iter()
            .chain(capture.head.files.keys())
            .cloned()
            .collect();
        let mut functions: HashMap<&'a str, Vec<&'a EngineEntity>> = HashMap::new();
        for entity in capture.code.iter().flat_map(|p| &p.entities) {
            let member = entity.kind == "member"
                && !matches!(
                    entity.subkind.as_deref(),
                    Some("type-member" | "signature" | "enum-member")
                );
            let decl = entity.kind == "declaration"
                && matches!(entity.subkind.as_deref(), Some("function" | "variable"));
            if entity.provider == "typescript" && (member || decl) {
                functions
                    .entry(entity.location.file.as_str())
                    .or_default()
                    .push(entity);
            }
        }
        let mismatched = input
            .checks
            .content
            .mismatched_files
            .iter()
            .flatten()
            .map(String::as_str)
            .collect();
        Self {
            capture,
            facts,
            reversed: facts.bundles.iter().rev().map(BundleRef).collect(),
            known,
            functions,
            mismatched,
            invalid_files: HashSet::new(),
            reported_gaps: HashSet::new(),
            line_tables: HashMap::new(),
            resolved_sources: HashMap::new(),
        }
    }

    pub(super) fn note_gap(
        &mut self,
        output: &mut ProviderOutput,
        path: Option<&str>,
        detail: String,
    ) {
        if self.reported_gaps.insert(detail.clone()) {
            gap(output, SOURCE.families, path, None, detail);
        }
    }

    pub(super) fn invalidate_source(&mut self, source: &ScriptSource<'_>) {
        match source {
            ScriptSource::Direct { file, .. } => {
                self.invalid_files.insert(file.clone());
            }
            ScriptSource::Mapped { map, .. } => {
                let root = self
                    .facts
                    .manifest
                    .source_root
                    .as_deref()
                    .or(map.source_root.as_deref());
                for raw in &map.sources {
                    if let SourceResolution::Captured { file } =
                        resolve_original_source(raw, &self.known, root)
                    {
                        self.invalid_files.insert(file);
                    }
                }
            }
        }
    }
}

fn sources_content_ok(map: &ParsedSourceMap, raw_source: &str, head_text: &str) -> bool {
    map.sources_content.as_ref().is_none_or(|content| {
        !map.sources
            .iter()
            .zip(content)
            .any(|(src, val)| src == raw_source && val.as_str().is_some_and(|s| s != head_text))
    })
}

fn is_compiled_output_mismatch(
    clean_url: &str,
    captured_file: &str,
    source_root: Option<&str>,
) -> bool {
    let url_path = clean_url.strip_prefix("file://").unwrap_or(clean_url);
    let rooted_path = source_root
        .and_then(|root| {
            let root = root
                .strip_prefix("file://")
                .unwrap_or(root)
                .trim_end_matches('/');
            url_path
                .strip_prefix(root)
                .and_then(|rest| rest.strip_prefix('/'))
        })
        .unwrap_or(url_path);
    let in_output = |path: &str, dir: &str| {
        path == dir || path.starts_with(&format!("{dir}/")) || path.contains(&format!("/{dir}/"))
    };
    ["dist", "build", "bundle", "out"]
        .iter()
        .any(|dir| in_output(rooted_path, dir) && !in_output(captured_file, dir))
}

fn has_usable_mapping(map: &ParsedSourceMap) -> bool {
    map.lines.iter().flatten().any(|segment| {
        usize::try_from(segment.source_index)
            .ok()
            .and_then(|index| map.sources.get(index))
            .is_some_and(|source| !source.is_empty())
    })
}

pub(super) fn resolve_script_source<'a>(
    ctx: &mut V8Context<'a>,
    url: &str,
    output: &mut ProviderOutput,
) -> Option<ScriptSource<'a>> {
    let clean = url.split(['?', '#']).next().unwrap_or(url);
    let root = ctx.facts.manifest.source_root.as_deref();
    if let Some(bundle) = match_script_url(url, &ctx.facts.bundles) {
        if match_script_url(url, &ctx.reversed).is_none_or(|other| !std::ptr::eq(bundle, other.0)) {
            ctx.note_gap(
                output,
                None,
                format!("Ambiguous bundle match for V8 coverage script {clean}."),
            );
            return None;
        }
        let Some(text) = bundle.bundle_text.as_deref() else {
            ctx.note_gap(
                output,
                None,
                format!("Missing bundle text for {}.", bundle.bundle_path),
            );
            return None;
        };
        if let Some(map) = bundle.source_map.as_ref() {
            let source = ScriptSource::Mapped {
                bundle_path: &bundle.bundle_path,
                text,
                map,
            };
            if !has_usable_mapping(map) {
                ctx.note_gap(
                    output,
                    Some(&bundle.bundle_path),
                    format!(
                        "Source map for {} has no usable mappings.",
                        bundle.bundle_path
                    ),
                );
                return None;
            }
            return Some(source);
        }
        if let SourceResolution::Captured { file } =
            resolve_original_source(clean, &ctx.known, root)
            && ctx.capture.head.files.get(&file).map(String::as_str) == Some(text)
        {
            return Some(ScriptSource::Direct { file, text });
        }
        ctx.note_gap(
            output,
            None,
            format!("Missing or unusable source map for {}.", bundle.bundle_path),
        );
        return None;
    }
    if let SourceResolution::Captured { file } = resolve_original_source(clean, &ctx.known, root)
        && (file.ends_with(".js") || file.ends_with(".mjs") || file.ends_with(".cjs"))
        && !is_compiled_output_mismatch(clean, &file, root)
        && let Some(text) = ctx.capture.head.files.get(&file)
    {
        return Some(ScriptSource::Direct { file, text });
    }
    ctx.note_gap(
        output,
        None,
        format!("V8 coverage script {clean} has no matching bundle or source map."),
    );
    None
}

pub(super) fn resolve_source_file(
    ctx: &mut V8Context<'_>,
    map: &ParsedSourceMap,
    raw_source: &str,
    output: &mut ProviderOutput,
) -> Option<String> {
    let cache_key = (std::ptr::from_ref(map) as usize, raw_source.to_string());
    if let Some(file) = ctx.resolved_sources.get(&cache_key) {
        return file.clone();
    }
    let root = ctx
        .facts
        .manifest
        .source_root
        .as_deref()
        .or(map.source_root.as_deref());
    let file = match resolve_original_source(raw_source, &ctx.known, root) {
        SourceResolution::External => None,
        SourceResolution::Ambiguous { raw_source } => {
            ctx.note_gap(
                output,
                None,
                format!("Ambiguous source map path {raw_source}."),
            );
            None
        }
        SourceResolution::Captured { file } => {
            let head_ok = ctx.capture.head.files.get(&file).is_some_and(|head_text| {
                !ctx.mismatched.contains(file.as_str())
                    && sources_content_ok(map, raw_source, head_text)
            });
            if !head_ok {
                ctx.invalid_files.insert(file.clone());
                ctx.note_gap(
                    output,
                    Some(&file),
                    format!("Source map for {file} does not match captured head."),
                );
                None
            } else {
                Some(file)
            }
        }
    };
    ctx.resolved_sources.insert(cache_key, file.clone());
    file
}

fn checked_source_position(
    ctx: &mut V8Context<'_>,
    file: &str,
    line: i64,
    column0: i64,
    output: &mut ProviderOutput,
) -> Option<(u32, u32)> {
    let line = u32::try_from(line).ok().filter(|&line| line > 0)?;
    let column0 = u32::try_from(column0).ok()?;
    let text = ctx.capture.head.files.get(file)?;
    let table_key = format!("source:{file}");
    let valid = ctx
        .line_tables
        .entry(table_key)
        .or_insert_with(|| LineTable::build(text))
        .valid_position(line, column0);
    if !valid {
        ctx.invalid_files.insert(file.to_string());
        ctx.note_gap(
            output,
            Some(file),
            format!("Source map position out of range for {file}."),
        );
        return None;
    }
    Some((line, column0.checked_add(1)?))
}

pub(super) fn resolve_segment_position(
    ctx: &mut V8Context<'_>,
    map: &ParsedSourceMap,
    seg: &DecodedSourceMapSegment,
    output: &mut ProviderOutput,
) -> Option<(String, (u32, u32))> {
    let idx = usize::try_from(seg.source_index).ok()?;
    let raw_source = map.sources.get(idx)?;
    if raw_source.is_empty() {
        return None;
    }
    let file = resolve_source_file(ctx, map, raw_source, output)?;
    let position = checked_source_position(
        ctx,
        &file,
        seg.original_line.checked_add(1)?,
        seg.original_column,
        output,
    )?;
    Some((file, position))
}

pub(super) fn map_offset(
    ctx: &mut V8Context<'_>,
    source: &ScriptSource<'_>,
    line0: u32,
    col0: u32,
    output: &mut ProviderOutput,
) -> Option<(String, (u32, u32))> {
    match source {
        ScriptSource::Direct { file, .. } => {
            if ctx.mismatched.contains(file.as_str()) {
                ctx.invalid_files.insert(file.clone());
                ctx.note_gap(
                    output,
                    Some(file),
                    format!("Source map for {file} does not match captured head."),
                );
                return None;
            }
            Some((file.clone(), (line0.checked_add(1)?, col0.checked_add(1)?)))
        }
        ScriptSource::Mapped { map, .. } => {
            let at = resolve_source_map_location(map, i64::from(line0), i64::from(col0))?;
            let file = resolve_source_file(ctx, map, &at.source, output)?;
            let position = checked_source_position(ctx, &file, at.line, at.column, output)?;
            Some((file, position))
        }
    }
}
