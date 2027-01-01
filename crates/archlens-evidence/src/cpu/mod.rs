//! Sampled V8 self time at captured compiler declarations and members.

use std::collections::HashMap;

use archlens_core::connectors::runtime::{
    ParsedRuntimeBundle, RuntimeInputFacts, resolve_source_map_location,
};
use archlens_core::js::JsNumbers;
use archlens_runtime::runtime::facts::{
    BundleUrl, SourceResolution, match_script_url, resolve_original_source,
};
use archlens_runtime::runtime::profile::cpu_profile_of;
use archlens_types::graph::ProviderOutput;
use archlens_types::graph::attach::{Family, JoinKey};
use archlens_types::{EngineEntity, EngineLocation, EngineSnapshot};
use indexmap::{IndexMap, IndexSet};
use serde_json::{Value, json};

use super::{Capture, Source, gap};

const CPU: Family = Family {
    provider: "cpu-profile",
    kind: "cpu-profile-by-function",
    key: JoinKey::EntityId,
    link_roles: &[],
};

pub(super) const SOURCE: Source = Source {
    families: &[CPU],
    collect,
};

pub(super) const NEEDS: super::Needs = super::Needs {
    history: false,
    changes: false,
    measurements: true,
    code: true,
    on_request: true,
};

#[derive(Default)]
struct Time {
    self_us: f64,
    samples: usize,
}

impl Time {
    fn add(&mut self, time: Time) -> Result<(), String> {
        self.self_us += time.self_us;
        self.samples += time.samples;
        if !self.self_us.is_finite() {
            return Err("CPU self time exceeds the numeric range.".into());
        }
        Ok(())
    }

    fn attrs(self) -> Value {
        json!({"selfUs": self.self_us.to_json(), "samples": self.samples})
    }
}

type ProfileTimes = (HashMap<i64, Option<usize>>, IndexMap<i64, Time>, usize);

// The URL matcher takes the first of equally ranked paths. Check both orders
// without cloning bundle text or source maps.
struct BundleRef<'a>(&'a ParsedRuntimeBundle);

impl BundleUrl for BundleRef<'_> {
    fn url(&self) -> &str {
        self.0.url()
    }
}

fn position(
    facts: &RuntimeInputFacts,
    reversed: &[BundleRef<'_>],
    head: &EngineSnapshot,
    known: &IndexSet<String>,
    url: &str,
    raw: &Value,
) -> Option<EngineLocation> {
    // The shared profile reader coerces numbers and supplies sentinels for missing positions.
    let line = u32::try_from(raw["lineNumber"].as_u64()?).ok()?;
    let column = u32::try_from(raw["columnNumber"].as_u64()?).ok()?;
    let bundle = match_script_url(url, &facts.bundles)?;
    if !std::ptr::eq(bundle, match_script_url(url, reversed)?.0) {
        return None;
    }
    let root = facts.manifest.source_root.as_deref();
    let resolve =
        |source: &str, root: Option<&str>| match resolve_original_source(source, known, root) {
            SourceResolution::Captured { file } => Some(file),
            SourceResolution::External | SourceResolution::Ambiguous { .. } => None,
        };
    // Map lines are already one-based. Both V8 and map columns are zero-based UTF-16.
    let (file, line, column) = if let Some(map) = &bundle.source_map {
        let at = resolve_source_map_location(map, line.into(), column.into())?;
        let file = resolve(&at.source, root.or(map.source_root.as_deref()))?;
        let text = head.files.get(&file)?;
        if let Some(content) = &map.sources_content
            && map.sources.iter().zip(content).any(|(source, value)| {
                source == &at.source && value.as_str().is_some_and(|s| s != text)
            })
        {
            return None;
        }
        (
            file,
            u32::try_from(at.line).ok()?,
            u32::try_from(at.column).ok()?,
        )
    } else {
        let file = resolve(url.split(['?', '#']).next()?, root)?;
        if bundle.bundle_text.as_ref()? != head.files.get(&file)? {
            return None;
        }
        (file, line.checked_add(1)?, column)
    };
    (line > 0).then_some(EngineLocation {
        file,
        line,
        column: column.checked_add(1)?,
        end_line: None,
        end_column: None,
    })
}

fn innermost<'a>(
    functions: &[&'a EngineEntity],
    at: &EngineLocation,
    name: &str,
) -> Option<&'a EngineEntity> {
    let point = (at.line, at.column);
    let spans = functions.iter().filter_map(|&entity| {
        let loc = &entity.location;
        let start = (loc.line, loc.column);
        let end = loc.end_line.zip(loc.end_column)?;
        (start <= point && point < end).then_some((start, end, entity))
    });
    // A unique innermost span has both the latest start and the earliest end.
    // Checking the name earlier could silently select an enclosing function.
    let start = spans.clone().map(|s| s.0).max()?;
    let end = spans.clone().map(|s| s.1).min()?;
    let mut matches = spans.filter(|s| (s.0, s.1) == (start, end));
    let (_, _, entity) = matches.next()?;
    (matches.next().is_none() && super::matches_v8_function_name(entity, name)).then_some(entity)
}

fn row(id: &str, name: Option<String>, location: EngineLocation, attrs: Value) -> EngineEntity {
    EngineEntity {
        id: format!("{}:{id}", CPU.provider),
        provider: CPU.provider.into(),
        kind: "extension".into(),
        subkind: Some(CPU.kind.into()),
        name,
        qualified_name: None,
        exported: None,
        location,
        certainty: "measured".into(),
        text: None,
        attrs: Some(attrs),
    }
}

fn profile_times(
    raw: &Value,
    nodes: impl Iterator<Item = (usize, i64)>,
    samples: impl Iterator<Item = (usize, i64)>,
) -> Result<ProfileTimes, String> {
    let mut node_indices = HashMap::new();
    for (i, id) in nodes {
        if id >= 0 && raw["nodes"][i]["id"].as_i64() == Some(id) {
            node_indices
                .entry(id)
                .and_modify(|entry| *entry = None)
                .or_insert(Some(i));
        }
    }
    let mut by_node = IndexMap::<i64, Time>::new();
    let mut invalid = 0;
    for (i, id) in samples {
        // Only the delta at this sample's index measures its leaf. The folder
        // view's fallback for absent deltas would turn unknown time into zero.
        if id >= 0
            && raw["samples"][i].as_i64() == Some(id)
            && let Some(self_us) = raw["timeDeltas"][i].as_f64().filter(|us| *us >= 0.0)
        {
            by_node.entry(id).or_default().add(Time {
                self_us,
                samples: 1,
            })?;
        } else {
            invalid += 1;
        }
    }
    Ok((node_indices, by_node, invalid))
}

fn functions_by_file<'a>(
    entities: impl Iterator<Item = &'a EngineEntity>,
) -> HashMap<&'a str, Vec<&'a EngineEntity>> {
    let mut functions: HashMap<&'a str, Vec<&'a EngineEntity>> = HashMap::new();
    for entity in entities {
        if entity.provider == "typescript"
            && ((entity.kind == "member"
                && !matches!(
                    entity.subkind.as_deref(),
                    Some("type-member" | "signature" | "enum-member")
                ))
                || (entity.kind == "declaration" && entity.subkind.as_deref() == Some("function")))
        {
            functions
                .entry(entity.location.file.as_str())
                .or_default()
                .push(entity);
        }
    }
    functions
}

fn known_files(head: &EngineSnapshot) -> IndexSet<String> {
    head.inventory
        .iter()
        .chain(head.files.keys())
        .cloned()
        .collect()
}

fn collect(capture: &Capture<'_>) -> Result<Option<ProviderOutput>, String> {
    let Some(input) = capture.inputs.runtime else {
        return Ok(None);
    };
    let mut output = ProviderOutput {
        provider: CPU.provider.into(),
        ..ProviderOutput::default()
    };
    let Some(facts) = input.facts.as_ref().filter(|facts| {
        capture.matches_revision(input) && !facts.manifest.cpu_profile_path.is_empty()
    }) else {
        gap(
            &mut output,
            SOURCE.families,
            None,
            None,
            format!(
                "No CPU profile verified for this revision. {}",
                input.status_lines.join(" ")
            ),
        );
        return Ok(Some(output));
    };
    output.collected.insert(CPU.kind.into());

    let raw = &facts.cpu_profile;
    let profile = cpu_profile_of(raw);
    let (nodes, by_node, invalid) = profile_times(
        raw,
        profile
            .nodes
            .iter()
            .enumerate()
            .map(|(i, node)| (i, node.id)),
        profile.samples.iter().copied().enumerate(),
    )?;
    if invalid > 0 {
        gap(
            &mut output,
            SOURCE.families,
            None,
            None,
            format!("{invalid} CPU samples lack a valid node id or timeDelta."),
        );
    }

    let known = known_files(capture.head);
    let functions = functions_by_file(capture.code.iter().flat_map(|p| &p.entities));
    let reversed: Vec<_> = facts.bundles.iter().rev().map(BundleRef).collect();
    let mut linked = IndexMap::new();
    for (id, time) in by_node {
        let frame = nodes
            .get(&id)
            .copied()
            .flatten()
            .map(|i| (&profile.nodes[i].call_frame, &raw["nodes"][i]["callFrame"]));
        let name = frame
            .and_then(|(f, _)| f.function_name.as_deref())
            .filter(|s| !s.trim().is_empty());
        let at = frame
            .and_then(|(f, raw)| {
                position(
                    facts,
                    &reversed,
                    capture.head,
                    &known,
                    f.url.as_deref()?,
                    raw,
                )
            })
            .filter(|loc| {
                !input
                    .checks
                    .content
                    .mismatched_files
                    .iter()
                    .flatten()
                    .any(|p| p == &loc.file)
            });
        if let (Some(at), Some(name)) = (&at, name)
            && let Some(candidates) = functions.get(at.file.as_str())
            && let Some(entity) = innermost(candidates, at, name)
        {
            linked
                .entry(entity.id.as_str())
                .or_insert((entity, Time::default()))
                .1
                .add(time)?;
            continue;
        }
        let label = name.map_or_else(|| format!("CPU node {id}"), str::to_owned);
        let detail = at.as_ref().map_or_else(
            || format!("Unlinked CPU samples for {label} (node {id})."),
            |location| {
                format!(
                    "Unlinked CPU samples for {label} (node {id}) in {}.",
                    location.file
                )
            },
        );
        let item = row(
            &format!("node:{id}"),
            Some(label),
            at.unwrap_or_else(|| super::file_location(None)),
            time.attrs(),
        );
        gap(
            &mut output,
            SOURCE.families,
            (!item.location.file.is_empty()).then_some(item.location.file.as_str()),
            Some(&item.id),
            detail,
        );
        output.entities.push(item);
    }
    for (id, (entity, time)) in linked {
        let mut attrs = time.attrs();
        attrs["joinKey"] = json!(id);
        let mut item = row(id, entity.name.clone(), entity.location.clone(), attrs);
        item.qualified_name = entity.qualified_name.clone();
        output.entities.push(item);
    }
    Ok(Some(output))
}

#[cfg(test)]
mod tests;
