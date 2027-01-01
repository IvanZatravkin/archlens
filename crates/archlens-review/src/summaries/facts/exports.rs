use std::collections::{HashMap, HashSet};

use indexmap::{IndexMap, IndexSet};

use crate::summaries::model::ExportFact;
use archlens_core::js::js_trim;
use archlens_core::model::{Edge, FileInfo, SourceNode};

use super::paths::{
    ALIAS_RE, COMMENT_RE, EXPORT_HEAD_RE, EXPORT_RE, LEADING_TYPE_RE, NAMED_EXPORT_RE,
    NAMESPACE_EXPORT_RE, STAR_EXPORT_RE,
};

enum ParsedReexport {
    Named(Vec<(String, String)>),
    Star,
    Namespace(String),
}

struct ReexportTarget<'a> {
    target_file: Option<&'a str>,
    target_name: String,
}

#[derive(Default)]
struct ReexportIndex<'a> {
    named: HashMap<&'a str, HashMap<String, Vec<ReexportTarget<'a>>>>,
    namespaces: HashMap<&'a str, HashSet<String>>,
    star: HashMap<&'a str, IndexSet<&'a str>>,
    unparsed: HashMap<&'a str, IndexSet<&'a str>>,
    opaque_star: HashSet<&'a str>,
}

fn unquote_export_name(token: &str) -> String {
    let trimmed = js_trim(token);
    for quote in ['"', '\''] {
        if trimmed.starts_with(quote) && trimmed.ends_with(quote) {
            return trimmed
                .get(1..trimmed.len().saturating_sub(1))
                .unwrap_or("")
                .to_string();
        }
    }
    trimmed.to_string()
}

fn parse_reexport_text(raw_text: &str) -> Option<ParsedReexport> {
    let trimmed = js_trim(raw_text);
    if !EXPORT_RE.is_match(trimmed) {
        return None;
    }
    let header = EXPORT_HEAD_RE.replace(trimmed, "");
    if let Some(name) = NAMESPACE_EXPORT_RE.captures(&header).and_then(|c| c.get(1)) {
        return Some(ParsedReexport::Namespace(unquote_export_name(
            name.as_str(),
        )));
    }
    if STAR_EXPORT_RE.is_match(&header) {
        return Some(ParsedReexport::Star);
    }
    let body = NAMED_EXPORT_RE.captures(&header)?.get(1)?;
    let body = COMMENT_RE.replace_all(body.as_str(), " ");
    let bindings = body
        .split(',')
        .filter_map(|part| {
            let spec = LEADING_TYPE_RE.replace(js_trim(part), "");
            let spec = js_trim(&spec);
            if spec.is_empty() {
                return None;
            }
            Some(match ALIAS_RE.captures(spec) {
                Some(alias) => (
                    unquote_export_name(&alias[1]),
                    unquote_export_name(&alias[2]),
                ),
                None => {
                    let name = unquote_export_name(spec);
                    (name.clone(), name)
                }
            })
        })
        .collect();
    Some(ParsedReexport::Named(bindings))
}

fn build_reexport_index<'a>(
    edges: &'a [Edge],
    node_by_id: &HashMap<&str, &'a SourceNode>,
) -> ReexportIndex<'a> {
    let mut index = ReexportIndex::default();
    for edge in edges {
        if edge.kind != "reexport" && edge.kind != "type-import" {
            continue;
        }
        let Some(source) = node_by_id
            .get(edge.source.as_str())
            .filter(|n| n.kind == "file")
        else {
            continue;
        };
        let source_file = source.file.as_str();
        let target_file = node_by_id
            .get(edge.target.as_str())
            .filter(|n| n.kind == "file")
            .map(|n| n.file.as_str());
        let record_unparsed = |index: &mut ReexportIndex<'a>| match target_file {
            Some(target) => {
                index
                    .unparsed
                    .entry(source_file)
                    .or_default()
                    .insert(target);
            }
            None => {
                index.opaque_star.insert(source_file);
            }
        };
        let occurrences = edge.occurrences.as_deref().unwrap_or_default();
        if occurrences.is_empty() && edge.kind == "reexport" {
            record_unparsed(&mut index);
        }
        for occurrence in occurrences {
            match parse_reexport_text(&occurrence.text) {
                None => {
                    if edge.kind == "reexport" {
                        record_unparsed(&mut index);
                    }
                }
                Some(ParsedReexport::Namespace(name)) => {
                    index
                        .namespaces
                        .entry(source_file)
                        .or_default()
                        .insert(name);
                }
                Some(ParsedReexport::Star) => match target_file {
                    Some(target) => {
                        index.star.entry(source_file).or_default().insert(target);
                    }
                    None => {
                        index.opaque_star.insert(source_file);
                    }
                },
                Some(ParsedReexport::Named(bindings)) => {
                    let by_name = index.named.entry(source_file).or_default();
                    for (original, exported) in bindings {
                        by_name.entry(exported).or_default().push(ReexportTarget {
                            target_file,
                            target_name: original,
                        });
                    }
                }
            }
        }
    }
    index
}

enum Resolution<'a> {
    Unresolved,
    Ambiguous,
    Found(&'a ExportFact),
}

/// The only declaration among several matches.
fn single<'a>(found: &IndexMap<&str, &'a ExportFact>) -> Resolution<'a> {
    match found.len() {
        0 => Resolution::Unresolved,
        1 => Resolution::Found(found[0]),
        _ => Resolution::Ambiguous,
    }
}

pub(super) struct ExportResolver<'a> {
    index: ReexportIndex<'a>,
    exported_by_file: &'a HashMap<&'a str, Vec<&'a ExportFact>>,
    file_by_path: &'a HashMap<&'a str, &'a FileInfo>,
}

impl<'a> ExportResolver<'a> {
    pub(super) fn new(
        edges: &'a [Edge],
        node_by_id: &HashMap<&str, &'a SourceNode>,
        exported_by_file: &'a HashMap<&'a str, Vec<&'a ExportFact>>,
        file_by_path: &'a HashMap<&'a str, &'a FileInfo>,
    ) -> Self {
        Self {
            index: build_reexport_index(edges, node_by_id),
            exported_by_file,
            file_by_path,
        }
    }

    pub(super) fn resolve_export(
        &self,
        file_path: &str,
        export_name: &str,
        signature: &str,
    ) -> Option<&'a ExportFact> {
        match self.resolve(file_path, export_name, signature, &mut HashSet::new()) {
            Resolution::Found(found) => Some(found),
            _ => None,
        }
    }

    fn resolve(
        &self,
        file_path: &str,
        export_name: &str,
        signature: &str,
        visiting: &mut HashSet<(String, String)>,
    ) -> Resolution<'a> {
        let key = (file_path.to_string(), export_name.to_string());
        if !visiting.insert(key.clone()) {
            return Resolution::Unresolved;
        }
        let resolution = self.resolve_unvisited(file_path, export_name, signature, visiting);
        visiting.remove(&key);
        resolution
    }

    fn resolve_unvisited(
        &self,
        file_path: &str,
        export_name: &str,
        signature: &str,
        visiting: &mut HashSet<(String, String)>,
    ) -> Resolution<'a> {
        let index = &self.index;
        if index
            .namespaces
            .get(file_path)
            .is_some_and(|names| names.contains(export_name))
        {
            return Resolution::Unresolved;
        }

        if let Some(targets) = index
            .named
            .get(file_path)
            .and_then(|by_name| by_name.get(export_name))
            .filter(|targets| !targets.is_empty())
        {
            let mut resolved = IndexMap::new();
            for target in targets {
                let Some(target_file) = target.target_file else {
                    return Resolution::Unresolved;
                };
                match self.resolve(target_file, &target.target_name, signature, visiting) {
                    Resolution::Found(found) => {
                        resolved.insert(found.id.as_str(), found);
                    }
                    other => return other,
                }
            }
            return single(&resolved);
        }

        let local: &[&'a ExportFact] = self
            .exported_by_file
            .get(file_path)
            .map_or(&[], Vec::as_slice);
        let mut exact = local
            .iter()
            .filter(|ex| ex.name == export_name && ex.sig == signature);
        if let Some(&first) = exact.next() {
            return if exact.next().is_some() {
                Resolution::Ambiguous
            } else {
                Resolution::Found(first)
            };
        }

        let candidates: IndexSet<&str> = [index.star.get(file_path), index.unparsed.get(file_path)]
            .into_iter()
            .flatten()
            .flatten()
            .copied()
            .filter(|target| {
                self.file_by_path
                    .get(target)
                    .is_none_or(|info| info.exports.contains_key(export_name))
            })
            .collect();
        let mut resolved = IndexMap::new();
        for target_file in candidates {
            match self.resolve(target_file, export_name, signature, visiting) {
                Resolution::Ambiguous => return Resolution::Ambiguous,
                Resolution::Found(found) => {
                    resolved.insert(found.id.as_str(), found);
                }
                Resolution::Unresolved => {}
            }
        }

        let by_signature: Vec<&'a ExportFact> = local
            .iter()
            .copied()
            .filter(|ex| ex.sig == signature)
            .collect();
        if index.opaque_star.contains(file_path) {
            return if by_signature.is_empty() && resolved.is_empty() {
                Resolution::Unresolved
            } else {
                Resolution::Ambiguous
            };
        }
        if !resolved.is_empty() {
            return if by_signature.is_empty() {
                single(&resolved)
            } else {
                Resolution::Ambiguous
            };
        }
        match by_signature.as_slice() {
            [] => Resolution::Unresolved,
            [only] => Resolution::Found(only),
            _ => Resolution::Ambiguous,
        }
    }
}
