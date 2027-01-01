use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::LazyLock;

use archlens_types::{EngineSnapshot, ModuleTargetState};
use regex::Regex;

use archlens_types::ts_types::TypeScriptCollectionOutput;

use super::PROVIDER;
use super::imports::{is_code_path, kind_rank, syntax_key};
use super::names::{Names, Syntax, at_span};
use super::sites::{attach_import_gap, limit, location, missing_import, push_limit};
use super::{LiveSession, ProviderError, ProviderOutput};

/// Targets of symbols, certain or candidate, that lie outside the collected modules.
pub(super) fn symbol_limits(
    facts: &TypeScriptCollectionOutput,
    names: &Names,
    output: &mut ProviderOutput,
) {
    let outside = |file: &str, detail: String, line: u32, column: u32| {
        let at = Some(location(file, line, column, None));
        limit("uncaptured", detail, at, "symbols")
    };
    for fact in &facts.symbol_relations {
        let Some(target) = &fact.target else {
            continue;
        };
        if fact.external == Some(true) || names.has_module(&target.file_path) {
            continue;
        }
        let mut missing = outside(
            &fact.evidence.file_path,
            format!(
                "{} is a known symbol target outside the {PROVIDER} provider universe",
                target.file_path
            ),
            fact.evidence.line,
            fact.evidence.column,
        );
        missing.target_file = Some(target.file_path.clone());
        push_limit(output, missing, &[]);
    }
    for observation in &facts.evidence.symbol_sites {
        if observation.target.is_some() || observation.reason.is_none() {
            continue;
        }
        let mut seen = HashSet::new();
        for candidate in observation.candidates.iter().flatten() {
            let file = candidate.file.as_str();
            if !seen.insert(file)
                || names.has_module(file)
                || file.starts_with('/')
                || file.starts_with("bundled:")
                || file.split('/').any(|segment| segment == "node_modules")
            {
                continue;
            }
            let mut missing = outside(
                &observation.span.file,
                format!(
                    "{file} is a candidate symbol target outside the {PROVIDER} provider universe"
                ),
                observation.span.line,
                observation.span.column,
            );
            missing.target_file = Some(file.to_string());
            push_limit(output, missing, &[]);
        }
    }
}

/// Missing emit options and imports of code outside the provider.
pub(super) fn out_of_scope(
    facts: &TypeScriptCollectionOutput,
    syntax: &Syntax,
    names: &Names,
    rank: &HashMap<&str, usize>,
    output: &mut ProviderOutput,
) {
    let mut observations: Vec<_> = facts.evidence.module_sites.iter().collect();
    // `consumers.sort` of arch-engine: by file, then the kind as written; an observation calls a
    // dynamic import and a `require` an "import" too.
    observations.sort_by_key(|o| {
        let written = syntax.imports().get(&syntax_key(&o.span));
        let file = rank.get(o.span.file.as_str()).copied();
        (file, written.and_then(|&(kind, _)| kind_rank(kind)))
    });
    for observation in observations {
        if observation.runtime.is_none() {
            let specifier = observation.specifier.clone().unwrap_or_default();
            let at = at_span(&syntax_key(&observation.span));
            let mut missing = limit(
                "unresolved-import",
                format!(
                    "Unknown verbatimModuleSyntax for '{}'. Cannot determine whether '{specifier}' loads at runtime.",
                    observation.span.file
                ),
                Some(at.clone()),
                "imports",
            );
            missing.type_only = Some(false);
            attach_import_gap(&mut missing, at, specifier, "unknown", true);
            push_limit(output, missing, &["imports"]);
        }
        let Some(target) = observation.target.file.as_deref() else {
            continue;
        };
        if observation.target.state != ModuleTargetState::Internal
            || names.has_module(target)
            || !is_code_path(target)
        {
            continue;
        }
        let mut missing = limit(
            "uncaptured",
            format!(
                "{target} is outside the {PROVIDER} provider universe; facts for this import target are missing"
            ),
            Some(location(
                &observation.span.file,
                observation.span.line,
                0,
                None,
            )),
            "imports",
        );
        missing.target_file = Some(target.to_string());
        missing.type_only = Some(observation.kind == "type-import");
        attach_import_gap(
            &mut missing,
            at_span(&syntax_key(&observation.span)),
            observation.specifier.clone().unwrap_or_default(),
            "uncaptured",
            observation.runtime == Some(true),
        );
        push_limit(output, missing, &[]);
    }
}

/// Declaration files, and the references the source names but the graph does not follow.
pub(super) fn declaration_and_reference_limits(
    session: &dyn LiveSession,
    snapshot: &EngineSnapshot,
    output: &mut ProviderOutput,
) -> Result<(), ProviderError> {
    static DECLARATION: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\.d\.[cm]?ts$").expect("valid declaration-file pattern"));
    static AMD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"(?:^|[\r\n\u{2028}\u{2029}])[\t\x0b\x0c \u{a0}\u{1680}\u{2000}-\u{200a}\u{202f}\u{205f}\u{3000}\u{feff}]*///[\t\n\x0b\x0c\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]*<amd-dependency(?-u:\b)[^>]*(?-u:\b)path=["']([^"']+)["']"#,
        )
        .expect("valid AMD pattern")
    });
    for file in output.universe.clone() {
        if DECLARATION.is_match(&file) && snapshot.files.contains_key(&file) {
            missing_import(
                output,
                file,
                "Declaration files supply types only. Their imports were not collected."
                    .to_string(),
                0,
            );
        }
    }
    let modules: Vec<String> = output
        .entities
        .iter()
        .filter(|e| e.kind == "module")
        .map(|e| e.location.file.clone())
        .collect();
    let mut found: BTreeMap<usize, (String, Vec<(String, u32)>)> = BTreeMap::new();
    session
        .with_session(&mut |session| {
            for (index, path) in modules.iter().enumerate() {
                let Some(file) = session.file_for_path(path) else {
                    continue;
                };
                let mut limits: Vec<(String, u32)> = session
                    .file_reference_directives(file)
                    .into_iter()
                    .map(|(name, line)| {
                        (
                            format!("Triple-slash reference '{name}' was not followed"),
                            line,
                        )
                    })
                    .collect();
                let first = session
                    .ast()
                    .file_statements(file)
                    .first()
                    .map(|&statement| session.node_span(statement).start);
                let text = session.file_text(file);
                // Only the comments ahead of the first statement carry directives.
                let end = first.map_or(text.len(), |start| {
                    let mut units = 0;
                    text.char_indices()
                        .find(|(_, c)| {
                            let before = units;
                            units += c.len_utf16();
                            before >= start as usize
                        })
                        .map_or(text.len(), |(at, _)| at)
                });
                let leading = &text[..end];
                for c in AMD.captures_iter(leading) {
                    limits.push((format!("AMD dependency '{}' was not followed", &c[1]), 0));
                }
                found.insert(index, (path.clone(), limits));
            }
        })
        .map_err(ProviderError::Failed)?;
    for (file, limits) in found.into_values() {
        for (detail, line) in limits {
            missing_import(output, file.clone(), detail, line);
        }
    }
    Ok(())
}
