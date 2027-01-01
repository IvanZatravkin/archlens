use std::collections::HashSet;

use indexmap::IndexMap;

use crate::rust::cargo::{Manifest, TomlVal};
use crate::rust::types::OrderedMap;

use super::{Cargo, Lint, string, table};

fn lint_level(value: Option<&str>) -> Option<&str> {
    value.filter(|level| matches!(*level, "allow" | "warn" | "deny" | "forbid"))
}

/// `(level, priority)` of one lint entry.
fn lint_entry(raw: &TomlVal, label: &str) -> Result<(String, Option<f64>), String> {
    if let TomlVal::Str(level) = raw {
        return lint_level(Some(level))
            .map(|level| (level.to_string(), None))
            .ok_or_else(|| format!("{label} has invalid lint level \"{level}\""));
    }
    let Some(entry) = raw.as_table() else {
        return Err(format!("{label} must be a lint level string or table"));
    };
    let level = lint_level(string(Some(entry), "level"))
        .ok_or_else(|| format!("{label} has invalid or missing lint level"))?;
    let priority = match entry.get("priority") {
        None => None,
        Some(TomlVal::Int(value)) => Some(*value as f64),
        Some(TomlVal::Float(value)) if value.is_finite() => Some(*value),
        Some(_) => return Err(format!("{label} has non-numeric lint priority")),
    };
    Ok((level.to_string(), priority))
}

type Emitted = IndexMap<(String, String), Lint>;

fn tool_lints(
    crate_id: Option<&str>,
    manifest: &Manifest,
    prefix: &[&str],
    entries: &OrderedMap<String, TomlVal>,
    emitted: &mut Emitted,
    cargo: &mut Cargo,
) {
    let tool = prefix[prefix.len() - 1];
    for (lint, raw) in entries.iter() {
        if crate_id.is_some() && lint == "workspace" {
            continue;
        }
        let mut path = prefix.to_vec();
        path.push(lint);
        let line = manifest
            .line_of(&path)
            .or_else(|| manifest.line_of(prefix))
            .or_else(|| manifest.line_of(&prefix[..prefix.len() - 1]))
            .unwrap_or(1);
        match lint_entry(raw, &format!("[{}]", path.join("."))) {
            Err(detail) => cargo.limit(&manifest.file, Some(line), "parse-error", detail),
            Ok((level, priority)) => {
                emitted.insert(
                    (tool.to_string(), lint.clone()),
                    Lint {
                        workspace: crate_id.is_none(),
                        crate_id: crate_id.map(str::to_string),
                        manifest: manifest.file.clone(),
                        line,
                        tool: tool.to_string(),
                        lint: lint.clone(),
                        level,
                        inherited: false,
                        priority,
                    },
                );
            }
        }
    }
}

#[derive(Default)]
pub(super) struct WorkspaceLints {
    pub(super) lints: Vec<Lint>,
    has_table: bool,
    tools: HashSet<String>,
}

pub(super) fn workspace_lints(root: Option<&Manifest>, cargo: &mut Cargo) -> WorkspaceLints {
    let Some((root, lints)) = root.and_then(|root| {
        let lints = table(&root.doc, "workspace")?.get("lints")?;
        Some((root, lints))
    }) else {
        return WorkspaceLints::default();
    };
    let line = root.line_of(&["workspace", "lints"]);
    let Some(tools) = lints.as_table() else {
        let detail = "[workspace.lints] must be a table".to_string();
        cargo.limit(&root.file, line.or(Some(1)), "parse-error", detail);
        return WorkspaceLints::default();
    };
    let mut emitted = Emitted::new();
    let mut seen = HashSet::new();
    for (tool, entries) in tools.iter() {
        let prefix = ["workspace", "lints", tool.as_str()];
        let Some(entries) = entries.as_table() else {
            cargo.limit(
                &root.file,
                root.line_of(&prefix).or(line).or(Some(1)),
                "parse-error",
                format!("[workspace.lints.{tool}] must be a table"),
            );
            continue;
        };
        seen.insert(tool.clone());
        tool_lints(None, root, &prefix, entries, &mut emitted, cargo);
    }
    WorkspaceLints {
        lints: emitted.into_values().collect(),
        has_table: true,
        tools: seen,
    }
}

struct Inheritance<'a> {
    manifest: &'a Manifest,
    crate_id: &'a str,
    workspace: &'a WorkspaceLints,
}

impl Inheritance<'_> {
    /// Whether the crate asked to inherit, which holds even when there was nothing to take.
    fn apply(
        &self,
        prefix: &[&str],
        flag: &TomlVal,
        tool: Option<&str>,
        emitted: &mut Emitted,
        cargo: &mut Cargo,
    ) -> bool {
        let manifest = self.manifest;
        let mut path = prefix.to_vec();
        path.push("workspace");
        let line = manifest
            .line_of(&path)
            .or_else(|| manifest.line_of(prefix))
            .or_else(|| manifest.line_of(&["lints"]))
            .unwrap_or(1);
        let label = format!("[{}]", prefix.join("."));
        if flag.as_bool() != Some(true) {
            let detail = format!("{label}.workspace must be true");
            cargo.limit(&manifest.file, Some(line), "parse-error", detail);
            return false;
        }
        if !self.workspace.has_table
            || tool.is_some_and(|tool| !self.workspace.tools.contains(tool))
        {
            let target = tool.map_or_else(
                || "[workspace.lints]".to_string(),
                |tool| format!("[workspace.lints.{tool}]"),
            );
            let detail = format!("{label} inherits from {target}, which is missing or uncaptured");
            cargo.limit(&manifest.file, Some(line), "not-collected", detail);
            return true;
        }
        for lint in &self.workspace.lints {
            if tool.is_some_and(|tool| lint.tool != tool) {
                continue;
            }
            emitted.insert(
                (lint.tool.clone(), lint.lint.clone()),
                Lint {
                    workspace: false,
                    crate_id: Some(self.crate_id.to_string()),
                    manifest: manifest.file.clone(),
                    line,
                    inherited: true,
                    ..lint.clone()
                },
            );
        }
        true
    }
}

/// `(hasLints, lintsInherited)`, with the crate's lints appended.
pub(super) fn crate_lints(
    manifest: &Manifest,
    crate_id: &str,
    workspace: &WorkspaceLints,
    cargo: &mut Cargo,
) -> (bool, bool) {
    let Some(lints) = manifest.doc.get("lints") else {
        return (false, false);
    };
    let line = manifest.line_of(&["lints"]);
    let Some(document) = lints.as_table() else {
        let detail = "[lints] must be a table".to_string();
        cargo.limit(&manifest.file, line.or(Some(1)), "parse-error", detail);
        return (false, false);
    };
    let inheritance = Inheritance {
        manifest,
        crate_id,
        workspace,
    };
    let mut emitted = Emitted::new();
    let mut inherited = false;
    if let Some(flag) = document.get("workspace") {
        inherited |= inheritance.apply(&["lints"], flag, None, &mut emitted, cargo);
    }
    for (tool, entries) in document.iter() {
        if tool == "workspace" {
            continue;
        }
        let prefix = ["lints", tool.as_str()];
        let Some(entries) = entries.as_table() else {
            cargo.limit(
                &manifest.file,
                manifest.line_of(&prefix).or(line).or(Some(1)),
                "parse-error",
                format!("[lints.{tool}] must be a table"),
            );
            continue;
        };
        if let Some(flag) = entries.get("workspace") {
            inherited |= inheritance.apply(&prefix, flag, Some(tool), &mut emitted, cargo);
        }
        tool_lints(
            Some(crate_id),
            manifest,
            &prefix,
            entries,
            &mut emitted,
            cargo,
        );
    }
    let has_lints = !emitted.is_empty();
    cargo.lints.extend(emitted.into_values());
    (has_lints, inherited)
}
