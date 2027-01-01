use crate::encode::{clean_tab, flag, fmt_opt_num, fmt_share_pct, revision};
use crate::facts::cmp_ci;
use crate::model::CardBundle;
use archlens_core::js::{number_to_string, to_fixed};
use archlens_core::runtime::model::{RuntimeDeltaFolderFact, RuntimeDeltaRouteFact};
use archlens_runtime::runtime::delta::partition_delta_rows;
use indexmap::{IndexMap, IndexSet};
use std::collections::HashMap;

use super::types::{RuntimeDeltaFacts, SelectedDeltaRows};

fn fmt_opt_share_pct(v: Option<f64>) -> String {
    v.map_or_else(|| "-".to_string(), fmt_share_pct)
}

fn fmt_opt_delta_pp(v: Option<f64>) -> String {
    let Some(v) = v else {
        return "-".to_string();
    };
    let pp = v * 100.0;
    let sign = if pp >= 0.0 { "+" } else { "" };
    format!("{sign}{}pp", to_fixed(pp, 1))
}

// @topic source-map-runtime
/// TypeScript's defaults are `RUNTIME_TOP_ROUTES` and `RUNTIME_TOP_FOLDERS`.
pub fn select_runtime_delta_rows(
    facts: &RuntimeDeltaFacts,
    top_routes: usize,
    top_folders: usize,
) -> SelectedDeltaRows<'_> {
    let floor = facts.threshold.min_share_floor;
    SelectedDeltaRows {
        routes: partition_delta_rows(
            &facts.routes,
            |r| r.base_share.unwrap_or(0.0).max(r.head_share),
            floor,
            top_routes,
        )
        .shown,
        folders: partition_delta_rows(
            &facts.folders,
            |f| f.base_self_share.unwrap_or(0.0).max(f.head_self_share),
            floor,
            top_folders,
        )
        .shown,
    }
}

/// TypeScript's defaults are `RUNTIME_TOP_ROUTES` and `RUNTIME_TOP_FOLDERS`.
pub fn encode_runtime_delta_text(
    facts: &RuntimeDeltaFacts,
    top_routes: usize,
    top_folders: usize,
) -> String {
    let head_rev = revision(facts.head_revision.as_deref(), "head", 9);
    let base_rev = revision(facts.base_revision.as_deref(), "base", 9);
    let shown = select_runtime_delta_rows(facts, top_routes, top_folders);
    let title = if facts.mode == "snapshot" {
        format!("(snapshot) at {head_rev}")
    } else {
        format!("{base_rev} -> {head_rev}")
    };
    let mut lines = vec![format!(
        "# Runtime delta {title} ({}-level folders): {}; {} routes (showing {}), {} active folders (showing {}).",
        facts.folder_depth,
        facts.claim_note,
        facts.routes.len(),
        shown.routes.len(),
        facts.folders.len(),
        shown.folders.len(),
    )];
    for status in &facts.status_lines {
        lines.push(format!("# {}", clean_tab(status)));
    }
    let base_profile = facts
        .base_profile
        .as_ref()
        .map_or_else(String::new, |base| {
            format!(
                "; Base {} captured leaf, {} external",
                fmt_share_pct(base.captured_share),
                fmt_share_pct(base.external_share)
            )
        });
    lines.push("# Caveat (window): Times and calls reflect the profiled windows only; code not reached is not proven cold.".to_string());
    lines.push(format!(
        "# Caveat (libraries): Head {} captured leaf, {} external{base_profile}.",
        fmt_share_pct(facts.head_profile.captured_share),
        fmt_share_pct(facts.head_profile.external_share),
    ));
    lines.push("# Caveat (overhead): Sampling and precise coverage slow execution; comparisons use shares rather than absolute ms.".to_string());
    lines.push("# Tab-separated rows: `route\\tCALLER\\tCALLEE\\tPRESENCE\\tVERDICT\\tBASE_SHARE\\tHEAD_SHARE\\tDELTA\\tBASE_MS\\tHEAD_MS\\tBASE_CALLS\\tHEAD_CALLS\\tNO_IMPORT` then `folder\\tFOLDER\\tPRESENCE\\tVERDICT\\tBASE_SELF_SHARE\\tHEAD_SELF_SHARE\\tDELTA\\tBASE_SELF_MS\\tHEAD_SELF_MS\\tBASE_CALLS\\tHEAD_CALLS`.".to_string());
    for r in shown.routes {
        lines.push(format!(
            "route\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            clean_tab(&r.caller_folder),
            clean_tab(&r.callee_folder),
            r.presence,
            r.verdict,
            fmt_opt_share_pct(r.base_share),
            fmt_share_pct(r.head_share),
            fmt_opt_delta_pp(r.share_delta),
            fmt_opt_num(r.base_union_ms),
            number_to_string(r.head_union_ms),
            fmt_opt_num(r.base_calls),
            fmt_opt_num(r.head_calls),
            flag(r.no_import),
        ));
    }
    for f in shown.folders {
        lines.push(format!(
            "folder\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            clean_tab(&f.folder),
            f.presence,
            f.verdict,
            fmt_opt_share_pct(f.base_self_share),
            fmt_share_pct(f.head_self_share),
            fmt_opt_delta_pp(f.self_share_delta),
            fmt_opt_num(f.base_self_ms),
            number_to_string(f.head_self_ms),
            fmt_opt_num(f.base_calls),
            fmt_opt_num(f.head_calls),
        ));
    }
    lines.join("\n") + "\n"
}

pub fn encode_runtime_delta_cards(facts: &RuntimeDeltaFacts) -> CardBundle {
    let mut folder_set: IndexSet<&str> = IndexSet::new();
    let mut by_name: HashMap<&str, &RuntimeDeltaFolderFact> = HashMap::new();
    for f in &facts.folders {
        folder_set.insert(&f.folder);
        by_name.insert(&f.folder, f);
    }
    for r in &facts.routes {
        folder_set.insert(&r.caller_folder);
        folder_set.insert(&r.callee_folder);
    }
    let mut folders: Vec<&str> = folder_set.into_iter().collect();
    folders.sort_by(|a, b| cmp_ci(a, b));
    let mut incident: HashMap<&str, Vec<(&str, &str, &RuntimeDeltaRouteFact)>> =
        folders.iter().map(|&name| (name, Vec::new())).collect();
    for r in &facts.routes {
        if let Some(list) = incident.get_mut(r.caller_folder.as_str()) {
            list.push(("out", &r.callee_folder, r));
        }
        if let Some(list) = incident.get_mut(r.callee_folder.as_str()) {
            list.push(("in", &r.caller_folder, r));
        }
    }

    let mut index = vec![format!(
        "# Runtime-delta folder cards ({}; {} folders; {} routes; {}).",
        facts.mode,
        folders.len(),
        facts.routes.len(),
        facts.claim_note,
    )];
    let snapshot = facts.mode == "snapshot";
    let mut cards = IndexMap::new();
    for &name in &folders {
        index.push(format!("cards/{name}.txt\t{name}"));
        let mut lines = vec![match by_name.get(name) {
            Some(f) => format!(
                "folder={name} presence={} verdict={} base_self_share={} head_self_share={} delta={} base_calls={} head_calls={}",
                f.presence,
                f.verdict,
                fmt_opt_share_pct(f.base_self_share),
                fmt_share_pct(f.head_self_share),
                fmt_opt_delta_pp(f.self_share_delta),
                fmt_opt_num(f.base_calls),
                fmt_opt_num(f.head_calls),
            ),
            None => {
                let (verdict, base_share, delta) = if snapshot {
                    ("snapshot", "-", "-")
                } else {
                    ("within-noise", "0.0%", "+0.0pp")
                };
                format!(
                    "folder={name} presence=both verdict={verdict} base_self_share={base_share} head_self_share=0.0% delta={delta} base_calls=- head_calls=-"
                )
            }
        }];
        for &(dir, partner, r) in incident.get(name).into_iter().flatten() {
            lines.push(format!(
                "route\t{dir}\t{}\tpresence={}\tverdict={}\tbase_share={}\thead_share={}\tdelta={}\tno_import={}",
                clean_tab(partner),
                r.presence,
                r.verdict,
                fmt_opt_share_pct(r.base_share),
                fmt_share_pct(r.head_share),
                fmt_opt_delta_pp(r.share_delta),
                flag(r.no_import),
            ));
        }
        cards.insert(name.to_string(), lines.join("\n") + "\n");
    }
    CardBundle {
        index: index.join("\n") + "\n",
        cards,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn share_changes_keep_the_sign_typescript_prints() {
        assert_eq!(
            [Some(-0.0), Some(-0.0001), Some(0.0125), None].map(fmt_opt_delta_pp),
            ["+0.0pp", "-0.0pp", "+1.3pp", "-"]
        );
    }
}
