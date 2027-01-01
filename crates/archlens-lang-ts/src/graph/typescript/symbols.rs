use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value};

use archlens_types::EngineSnapshot;
use archlens_types::ts_types::{DeclRef, EngineLocation, TypeScriptCollectionOutput};

use super::ProviderOutput;
use super::names::Names;
use super::sites::{location, relation, site};

fn line_count(text: &str) -> usize {
    text.matches('\n').count() + usize::from(!text.is_empty() && !text.ends_with('\n'))
}

/// Module and declaration entities with `exported`, and their containment.
pub(super) fn declarations(
    snapshot: &EngineSnapshot,
    facts: &TypeScriptCollectionOutput,
    rank: &HashMap<&str, usize>,
    output: &mut ProviderOutput,
) -> Names {
    static TEST_FILE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\.(?:test|spec)\.[cm]?[jt]sx?$").expect("valid test-file pattern")
    });
    let refs: HashMap<(&str, u32, u32), &DeclRef> = facts
        .evidence
        .declarations
        .iter()
        .map(|d| {
            let at = (d.location.file.as_str(), d.location.line, d.location.column);
            (at, &d.decl_ref)
        })
        .collect();
    let exported: HashSet<(&str, u32, &str)> = facts
        .evidence
        .modules
        .iter()
        .flat_map(|module| {
            module.exports.iter().filter_map(|export| {
                let target = export.target.as_ref()?;
                (target.file == module.file).then_some((
                    target.file.as_str(),
                    target.start,
                    target.kind.as_str(),
                ))
            })
        })
        .collect();

    let mut entities = facts.entities.clone();
    entities.sort_by_key(|entity| {
        (
            entity.kind != "module",
            rank.get(entity.location.file.as_str()).copied(),
        )
    });
    let mut names = Names::default();
    for entity in &mut entities {
        let file = entity.location.file.clone();
        if entity.kind == "module" {
            let kind = if TEST_FILE.is_match(&file) {
                "test"
            } else {
                "production"
            };
            entity.subkind = Some(kind.to_string());
            if let Some(source) = snapshot.files.get(&file) {
                let mut attrs = Map::new();
                attrs.insert("lineCount".to_string(), line_count(source).into());
                entity.attrs = Some(Value::Object(attrs));
            }
            names.add_module(file);
            continue;
        }
        let at = (entity.location.line, entity.location.column);
        entity.exported = Some(
            refs.get(&(file.as_str(), at.0, at.1))
                .is_some_and(|r| exported.contains(&(r.file.as_str(), r.start, r.kind.as_str()))),
        );
        let name = entity
            .qualified_name
            .clone()
            .or_else(|| entity.name.clone());
        if let Some(name) = name {
            names.add_entity(file, name, entity.id.clone(), at.0, at.1);
        }
    }
    let mut relations = facts.relations.clone();
    relations.sort_by_key(|r| rank.get(r.location.file.as_str()).copied());
    output.entities = entities;
    output.relations = relations;
    names
}

pub(super) fn contain(
    output: &mut ProviderOutput,
    parent: String,
    child: &str,
    at: &EngineLocation,
) {
    output.relations.push(relation(
        "contains",
        &parent,
        Some(child.to_string()),
        at.clone(),
        "syntax",
    ));
}

/// Symbol site entities and relations, with intrinsic JSX kept syntax-only.
pub(super) fn symbol_relations(
    facts: &TypeScriptCollectionOutput,
    names: &Names,
    rank: &HashMap<&str, usize>,
    output: &mut ProviderOutput,
) {
    let mut ordered: Vec<_> = facts.symbol_relations.iter().collect();
    ordered.sort_by_key(|fact| rank.get(fact.evidence.file_path.as_str()).copied());
    for fact in ordered {
        let evidence = &fact.evidence;
        let at = location(
            &evidence.file_path,
            evidence.line,
            evidence.column,
            evidence.end_line.zip(evidence.end_column),
        );
        let is_module =
            fact.source.kind.as_deref() == Some("module") && fact.source.name == "<module>";
        let owner = (!is_module)
            .then(|| names.symbol(&fact.source).map(str::to_string))
            .flatten()
            .or_else(|| names.module(&evidence.file_path));
        // Components (including ui.Button) have a declaration or unresolved
        // operand. build_intrinsic_jsx deliberately supplies neither.
        let intrinsic_jsx =
            fact.kind == "jsx" && fact.target.is_none() && fact.target_text.is_none();
        let mut attrs = Map::new();
        attrs.insert("resolved".into(), fact.target.is_some().into());
        if intrinsic_jsx {
            attrs.insert("intrinsic".into(), true.into());
        }
        if fact.external == Some(true) {
            attrs.insert("external".into(), true.into());
        }
        let text = fact
            .operand_text
            .clone()
            .or_else(|| fact.target_text.clone());
        let entity = site(&fact.kind, at.clone(), text, Value::Object(attrs));
        let id = entity.id.clone();
        output.entities.push(entity);
        if let Some(owner) = owner {
            contain(output, owner, &id, &at);
        }
        if intrinsic_jsx {
            continue;
        }

        let kind = match fact.kind.as_str() {
            "call" => "calls",
            "construct" => "constructs",
            "jsx" => "jsx",
            "reference" => "references",
            "type-reference" => "type-references",
            _ => continue,
        };
        let target = fact
            .target
            .as_ref()
            .filter(|_| fact.external != Some(true))
            .and_then(|target| names.symbol(target))
            .map(str::to_string);
        let certainty = if fact.target.is_some() {
            "compiler"
        } else {
            "syntax"
        };
        let mut edge = relation(kind, &id, target, at, certainty);
        edge.resolved = fact.target.is_some();
        edge.external = (fact.external == Some(true)).then_some(true);
        if edge.to.is_none() {
            edge.to_text = match &fact.target {
                None => fact.target_text.clone(),
                Some(target) => Some(format!(
                    "{}#{}",
                    target.file_path,
                    target.qualified_name.as_ref().unwrap_or(&target.name)
                )),
            };
        }
        let target_name = fact
            .target
            .as_ref()
            .map(|target| target.name.as_str())
            .or(fact.target_text.as_deref())
            .unwrap_or("");
        let mut attrs = Map::new();
        attrs.insert("targetName".into(), target_name.into());
        if let Some(target) = &fact.target {
            attrs.insert("targetFile".into(), target.file_path.clone().into());
        }
        edge.attrs = Some(Value::Object(attrs));
        output.relations.push(edge);
    }
}
