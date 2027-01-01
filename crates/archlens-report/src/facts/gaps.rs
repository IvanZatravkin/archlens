use super::ReportFacts;
use super::side::{SIDES, extension, snapshot};
use crate::ts_scope::configured_files;
use archlens_core::js::to_lower_case;
use archlens_engine::{discover_nested_tsconfigs, resolve_snapshot_tsconfig};
use archlens_report_model::records::FlowSide;
use archlens_types::snapshot::{Config, EngineSnapshot};
use indexmap::{IndexMap, IndexSet};
use std::collections::BTreeMap;

const NAMES_PER_FILE: usize = 6;
pub(super) const FILES_PER_GROUP: usize = 12;
/// Gap codes after which the passed or constructed code is not entered at all.
const UNENTERED: [&str; 4] = [
    "callback-contract-unknown",
    "callback-unresolved",
    "worker-entry-unresolved",
    "worker-wrapper-unresolved",
];

/// `file: a, b, … 3 more`.
pub(super) fn file_names(indent: &str, file: &str, names: &[&str]) -> String {
    let shown = names[..names.len().min(NAMES_PER_FILE)].join(", ");
    let more = if names.len() > NAMES_PER_FILE {
        format!(", … {} more", names.len() - NAMES_PER_FILE)
    } else {
        String::new()
    };
    format!("{indent}{file}: {shown}{more}")
}

fn nested_project_hint(facts: &ReportFacts<'_>) -> Option<String> {
    let sources = &facts.data.review.sources.head;
    let nested = discover_nested_tsconfigs(sources.keys().map(String::as_str));
    if nested.is_empty() {
        return None;
    }
    let snapshot = EngineSnapshot {
        label: String::new(),
        revision: None,
        files: sources
            .iter()
            .map(|(p, t)| (p.clone(), t.clone()))
            .collect(),
        links: BTreeMap::new(),
        directories: Vec::new(),
        uncaptured: Vec::new(),
        inventory: Vec::new(),
        fingerprint: String::new(),
    };
    let (tsconfig, _) = resolve_snapshot_tsconfig(&snapshot, &Config::default());
    let is_ts = |file: &str| {
        extension(file).is_some_and(|e| {
            matches!(
                e.to_ascii_lowercase().as_str(),
                "ts" | "tsx" | "cts" | "ctsx" | "mts" | "mtsx"
            )
        })
    };
    let under = |config: &str, file: &str| {
        file.starts_with(&config[..config.len() - "tsconfig.json".len()])
    };
    let relevant: Vec<&String> = match &tsconfig {
        Some(tsconfig) => {
            let changed: Vec<&str> = facts
                .by_head
                .keys()
                .map(String::as_str)
                .filter(|file| is_ts(file) && sources.contains_key(*file))
                .collect();
            if !nested
                .iter()
                .any(|config| changed.iter().any(|file| under(config, file)))
            {
                return None;
            }
            let selected: IndexSet<String> = configured_files(&snapshot.files, tsconfig)?
                .iter()
                .map(|file| to_lower_case(file))
                .collect();
            let outside: Vec<&str> = changed
                .into_iter()
                .filter(|file| !selected.contains(&to_lower_case(file)))
                .collect();
            nested
                .iter()
                .filter(|config| outside.iter().any(|file| under(config, file)))
                .collect()
        }
        None if sources.keys().any(|file| is_ts(file)) => nested.iter().collect(),
        None => return None,
    };
    if relevant.is_empty() {
        return None;
    }
    let shown: Vec<&str> = relevant.iter().take(6).map(|c| c.as_str()).collect();
    let more = if relevant.len() > 6 {
        format!(", … {} more", relevant.len() - 6)
    } else {
        String::new()
    };
    let reason = match &tsconfig {
        Some(tsconfig) => format!(
            "changed head TypeScript files are outside root {tsconfig} project selection; relevant nested tsconfig(s)"
        ),
        None => "no root tsconfig.json at head; discovered nested tsconfig(s)".to_owned(),
    };
    Some(format!(
        "  {reason}: {}{more} (pass --project <path> or set \"project\" in --config)",
        shown.join(", ")
    ))
}

pub(super) fn push_gaps(
    out: &mut Vec<String>,
    facts: &ReportFacts<'_>,
    languages: &IndexSet<&'static str>,
    project: Option<&str>,
) {
    let data = facts.data;
    out.push("analysis gaps:".to_owned());
    out.extend(languages.iter().map(|note| format!("  {note}")));
    if data.execution.is_none() {
        out.push(
            "  no execution analysis in this bundle: lanes and messages cannot be checked"
                .to_owned(),
        );
    }
    for side in SIDES {
        let Some(snapshot) = snapshot(data, side) else {
            break;
        };
        let name = side.as_str();
        if snapshot.contexts.is_empty() {
            let sources = match side {
                FlowSide::Base => &data.review.sources.base,
                FlowSide::Head => &data.review.sources.head,
            };
            let code: Vec<&str> = data
                .artifacts
                .iter()
                .filter(|a| a.category == "code" && sources.contains_key(&a.path))
                .map(|a| a.path.as_str())
                .collect();
            let standalone = |path: &str| {
                extension(path)
                    .is_some_and(|e| matches!(e.to_ascii_lowercase().as_str(), "mjs" | "cjs"))
            };
            out.push(if code.is_empty() {
                format!("  no TypeScript or JavaScript at {name}: lanes are authored lanes; anchor them by file, lines and quote")
            } else if code.iter().all(|path| standalone(path)) {
                format!("  only standalone .mjs/.cjs scripts at {name} (no app TS/JS entry): lanes are authored lanes, or add execution.entries if a script is the entry")
            } else {
                format!("  no entry point found at {name}: add a trusted config with execution.entries naming the page or process entry")
            });
        }
        if side == FlowSide::Head && project.is_none_or(str::is_empty) {
            out.extend(nested_project_hint(facts));
        }
        let mut codes: IndexMap<&str, usize> = IndexMap::new();
        for gap in &snapshot.gaps {
            *codes.entry(&gap.code).or_default() += 1;
        }
        let by_code: Vec<String> = codes.iter().map(|(c, n)| format!("{c} {n}")).collect();
        let by_code = if by_code.is_empty() {
            String::new()
        } else {
            format!(" ({})", by_code.join(", "))
        };
        out.push(format!("  {name}: {}{by_code}", snapshot.gaps.len()));
        if codes.contains_key("callback-contract-unknown") {
            out.push("    callback-contract-unknown: functions passed to unresolved APIs get no context; name such APIs in execution.callbacks of the trusted config".to_owned());
        }
        let changed = match side {
            FlowSide::Base => &facts.by_base,
            FlowSide::Head => &facts.by_head,
        };
        let reached: IndexSet<&str> = snapshot
            .reachable
            .iter()
            .map(|r| r.procedure_id.as_str())
            .collect();
        let mut unreached: IndexMap<&str, Vec<&str>> = IndexMap::new();
        for p in &snapshot.procedures {
            if p.kind == "callable"
                && changed.contains_key(&p.file)
                && !reached.contains(p.id.as_str())
            {
                unreached.entry(&p.file).or_default().push(&p.name);
            }
        }
        if !unreached.is_empty() {
            out.push("    callables in changed files that no context reaches (their calls, and any worker they create, are not analysed):".to_owned());
            for (file, names) in unreached.iter().take(FILES_PER_GROUP) {
                out.push(file_names("      ", file, names));
            }
            if unreached.len() > FILES_PER_GROUP {
                out.push(format!(
                    "      … {} more files",
                    unreached.len() - FILES_PER_GROUP
                ));
            }
        }
        let sites: IndexSet<String> = snapshot
            .gaps
            .iter()
            .filter(|g| UNENTERED.contains(&g.code.as_str()))
            .filter_map(|g| Some((g, g.location.as_ref()?)))
            .filter(|(_, l)| changed.contains_key(&l.file))
            .map(|(g, l)| format!("      {}:{} {}", l.file, l.line, g.code))
            .collect();
        if !sites.is_empty() {
            out.push("    sites in changed files whose function gets no context:".to_owned());
            out.extend(sites);
        }
    }
}
