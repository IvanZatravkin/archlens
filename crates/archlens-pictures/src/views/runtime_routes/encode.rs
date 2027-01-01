use crate::encode::{clean_tab, flag, fmt_opt_num, fmt_share_pct, out_first, revision};
use crate::facts::cmp_ci;
use crate::model::CardBundle;
use archlens_core::js::number_to_string;
use archlens_core::runtime::model::{RuntimeFilePairFact, RuntimeFolderFact, RuntimeRouteFact};
use indexmap::{IndexMap, IndexSet};
use std::cmp::Ordering;
use std::collections::HashMap;

use super::types::RuntimeFacts;

fn descending(a: f64, b: f64) -> Ordering {
    b.partial_cmp(&a).unwrap_or(Ordering::Equal)
}

/// TypeScript's defaults are `RUNTIME_TOP_ROUTES` and `RUNTIME_TOP_FOLDERS`.
pub fn encode_runtime_routes_text(
    facts: &RuntimeFacts,
    top_routes: usize,
    top_folders: usize,
) -> String {
    let head_rev = revision(facts.head_revision.as_deref(), "head", 9);
    let no_import_total = facts.routes.iter().filter(|r| r.no_import).count();
    let shown_routes = &facts.routes[..top_routes.min(facts.routes.len())];
    let shown_folders: Vec<&RuntimeFolderFact> = facts
        .folders
        .iter()
        .filter(|f| f.self_ms > 0.0 || f.stack_ms.unwrap_or(0.0) > 0.0)
        .take(top_folders)
        .collect();
    let stack_captured = facts
        .folders
        .iter()
        .any(|f| f.stack_ms.unwrap_or(0.0) > 0.0);

    let mut lines = vec![format!(
        "# Runtime routes at {head_rev} ({}-level folders): {} cross-folder routes ({no_import_total} no-import; showing top {}), {} folders{}.",
        facts.folder_depth,
        facts.routes.len(),
        shown_routes.len(),
        facts.folders.len(),
        if facts.coverage_missing {
            " (calls missing)"
        } else {
            ""
        },
    )];
    for status in &facts.status_lines {
        lines.push(format!("# {}", clean_tab(status)));
    }
    lines.push("# Caveat (window): Times and calls reflect this profiled window only; code not reached in this window is not proven cold.".to_string());
    lines.push(format!(
        "# Caveat (libraries): {} captured leaf, {} external/libraries, {} unmapped ({} unmapped {}, {} ambiguous {}); route and folder shares use stack-captured time{}.",
        fmt_share_pct(facts.breakdown.captured_share),
        fmt_share_pct(facts.breakdown.external_share),
        fmt_share_pct(facts.breakdown.unmapped_share),
        facts.unmapped_scripts,
        if facts.unmapped_scripts == 1 { "script" } else { "scripts" },
        facts.ambiguous_sources,
        if facts.ambiguous_sources == 1 { "source" } else { "sources" },
        if stack_captured { "" } else { " (0 ms)" },
    ));
    lines.push("# Caveat (overhead): Sampling and precise coverage add runtime overhead and can inhibit inlining; absolute ms are indicative while shares and call counts are comparable.".to_string());
    lines.push("# Tab-separated rows: `route\\tCALLER\\tCALLEE\\tUNION_MS\\tSHARE\\tCALLS\\tNO_IMPORT\\tFILE_PAIRS` then `folder\\tFOLDER\\tSELF_MS\\tSELF_SHARE\\tSTACK_MS\\tSTACK_SHARE\\tCALLS` (`CALLS=-` when coverage missing).".to_string());
    for r in shown_routes {
        lines.push(format!(
            "route\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            clean_tab(&r.caller_folder),
            clean_tab(&r.callee_folder),
            number_to_string(r.union_ms),
            fmt_share_pct(r.share),
            fmt_opt_num(r.calls),
            flag(r.no_import),
            r.file_pairs.unwrap_or(0),
        ));
    }
    for f in shown_folders {
        lines.push(format!(
            "folder\t{}\t{}\t{}\t{}\t{}\t{}",
            clean_tab(&f.folder),
            number_to_string(f.self_ms),
            fmt_share_pct(f.self_share),
            number_to_string(f.stack_ms.unwrap_or(0.0)),
            fmt_share_pct(f.stack_share.unwrap_or(0.0)),
            fmt_opt_num(f.calls.flatten()),
        ));
    }
    lines.join("\n") + "\n"
}

pub fn encode_runtime_routes_cards(facts: &RuntimeFacts) -> CardBundle {
    let file_pairs = facts.file_pairs.as_deref().unwrap_or_default();
    let mut folder_set: IndexSet<&str> = IndexSet::new();
    let mut by_name: HashMap<&str, &RuntimeFolderFact> = HashMap::new();
    for f in &facts.folders {
        folder_set.insert(&f.folder);
        by_name.insert(&f.folder, f);
    }
    for r in &facts.routes {
        folder_set.insert(&r.caller_folder);
        folder_set.insert(&r.callee_folder);
    }
    for pair in file_pairs {
        folder_set.insert(&pair.caller_folder);
        folder_set.insert(&pair.callee_folder);
    }
    let mut folders: Vec<&str> = folder_set.into_iter().collect();
    folders.sort_by(|a, b| cmp_ci(a, b));

    let mut incident: HashMap<&str, Vec<(&str, &str, &RuntimeRouteFact)>> =
        folders.iter().map(|&name| (name, Vec::new())).collect();
    for r in &facts.routes {
        if let Some(list) = incident.get_mut(r.caller_folder.as_str()) {
            list.push(("out", &r.callee_folder, r));
        }
        if let Some(list) = incident.get_mut(r.callee_folder.as_str()) {
            list.push(("in", &r.caller_folder, r));
        }
    }
    let mut incident_pairs: HashMap<&str, Vec<(&str, &RuntimeFilePairFact)>> =
        folders.iter().map(|&name| (name, Vec::new())).collect();
    for pair in file_pairs {
        let (caller, callee) = (pair.caller_folder.as_str(), pair.callee_folder.as_str());
        let sides = if caller == callee {
            vec![(caller, "intra")]
        } else {
            vec![(caller, "out"), (callee, "in")]
        };
        for (folder, dir) in sides {
            if let Some(list) = incident_pairs.get_mut(folder) {
                list.push((dir, pair));
            }
        }
    }

    let mut index = vec![format!(
        "# Runtime-routes folder cards ({} folders; {} routes; {}). Open cards/<folder>.txt for incident routes and top file pairs with file:line sites.",
        folders.len(),
        facts.routes.len(),
        if facts.coverage_missing {
            "calls missing"
        } else {
            "calls present"
        },
    )];
    let mut cards = IndexMap::new();
    for &name in &folders {
        index.push(format!("cards/{name}.txt\t{name}"));
        let f = by_name.get(name);
        let self_ms = f.map_or(0.0, |f| f.self_ms);
        let self_share = f.map_or(0.0, |f| f.self_share);
        let stack_ms = f.and_then(|f| f.stack_ms).unwrap_or(0.0);
        let stack_share = f.and_then(|f| f.stack_share).unwrap_or(0.0);
        let folder_calls = f.and_then(|f| f.calls.flatten());

        let mut routes = incident.get(name).cloned().unwrap_or_default();
        routes.sort_by(|a, b| {
            descending(a.2.union_ms, b.2.union_ms)
                .then_with(|| out_first(a.0).cmp(&out_first(b.0)))
                .then_with(|| cmp_ci(a.1, b.1))
        });
        let out_n = routes.iter().filter(|x| x.0 == "out").count();
        let in_n = routes.len() - out_n;
        let no_import_n = routes.iter().filter(|x| x.2.no_import).count();
        let mut lines = vec![format!(
            "folder={name} self_ms={} self_share={} stack_ms={} stack_share={} calls={} routes_out={out_n} routes_in={in_n} no_import_routes={no_import_n}",
            number_to_string(self_ms),
            fmt_share_pct(self_share),
            number_to_string(stack_ms),
            fmt_share_pct(stack_share),
            fmt_opt_num(folder_calls),
        )];
        for (dir, partner, r) in routes {
            lines.push(format!(
                "route\t{dir}\t{}\tunion_ms={}\tshare={}\tcalls={}\tno_import={}\tfile_pairs={}",
                clean_tab(partner),
                number_to_string(r.union_ms),
                fmt_share_pct(r.share),
                fmt_opt_num(r.calls),
                flag(r.no_import),
                r.file_pairs.unwrap_or(0),
            ));
        }
        let mut pairs = incident_pairs.get(name).cloned().unwrap_or_default();
        pairs.sort_by(|a, b| {
            descending(a.1.union_ms, b.1.union_ms)
                .then_with(|| cmp_ci(&a.1.caller_file, &b.1.caller_file))
                .then_with(|| cmp_ci(&a.1.callee_file, &b.1.callee_file))
        });
        for (dir, pair) in pairs.into_iter().take(20) {
            let site = match pair.line {
                Some(line) if line != 0 => format!("{}:{line}", pair.caller_file),
                _ => pair.caller_file.clone(),
            };
            lines.push(format!(
                "pair\t{dir}\t{}\t{}\tunion_ms={}\tshare={}\tcalls={}\tno_import={}",
                clean_tab(&site),
                clean_tab(&pair.callee_file),
                number_to_string(pair.union_ms),
                fmt_share_pct(pair.share),
                fmt_opt_num(pair.calls),
                flag(pair.no_import),
            ));
        }
        cards.insert(name.to_string(), lines.join("\n") + "\n");
    }
    CardBundle {
        index: index.join("\n") + "\n",
        cards,
    }
}
