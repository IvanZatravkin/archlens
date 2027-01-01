use crate::encode::{flag, fmt_compact_delta, out_first, revision, sorted_by};
use crate::facts::cmp_ci;
use crate::model::CardBundle;
use indexmap::IndexMap;
use std::collections::HashMap;

use super::types::{KindDeltaCounts, LinkChangesFacts, LinkPairFact};

fn fmt_by_kind(by_kind: &IndexMap<String, KindDeltaCounts>, kinds: &[String]) -> String {
    let parts: Vec<String> = kinds
        .iter()
        .filter_map(|k| {
            let d = by_kind.get(k)?;
            Some(format!("{k}:+{}/-{}/~{}", d.added, d.removed, d.modified))
        })
        .collect();
    if parts.is_empty() {
        "-".to_string()
    } else {
        parts.join(",")
    }
}

fn fmt_compact_kinds(by_kind: &IndexMap<String, KindDeltaCounts>, kinds: &[String]) -> String {
    let parts: Vec<String> = kinds
        .iter()
        .filter_map(|k| {
            let d = by_kind.get(k)?;
            Some(format!(
                "{k}:{}",
                fmt_compact_delta(d.added, d.removed, d.modified)
            ))
        })
        .collect();
    if parts.is_empty() {
        "-".to_string()
    } else {
        parts.join(",")
    }
}

fn link_pairs_alpha(facts: &LinkChangesFacts) -> Vec<&LinkPairFact> {
    sorted_by(&facts.pairs, |a, b| {
        cmp_ci(&a.src, &b.src).then_with(|| cmp_ci(&a.dst, &b.dst))
    })
}

fn of_total(shown: usize, total: u64) -> String {
    if shown as u64 == total {
        String::new()
    } else {
        format!(" of {total}")
    }
}

struct Site<'a> {
    file: &'a str,
    line: u32,
    removed: bool,
}

/// Where each folder pair's changed links are written, in file and line order.
fn pair_sites(facts: &LinkChangesFacts) -> HashMap<String, Vec<Site<'_>>> {
    let mut by_pair: HashMap<String, IndexMap<String, Site<'_>>> = HashMap::new();
    for e in &facts.edges {
        let sites = by_pair
            .entry(format!("{}\0{}", e.src_folder, e.dst_folder))
            .or_default();
        let key = format!("{}:{}", e.file, e.line);
        let removed = e.status == "removed" && sites.get(&key).is_none_or(|site| site.removed);
        sites.insert(
            key,
            Site {
                file: &e.file,
                line: e.line,
                removed,
            },
        );
    }
    by_pair
        .into_iter()
        .map(|(key, sites)| {
            let mut sites: Vec<Site<'_>> = sites.into_values().collect();
            sites.sort_by(|a, b| cmp_ci(a.file, b.file).then_with(|| a.line.cmp(&b.line)));
            (key, sites)
        })
        .collect()
}

pub fn encode_link_changes_text(facts: &LinkChangesFacts) -> String {
    let folders = sorted_by(&facts.folders, |a, b| cmp_ci(&a.label, &b.label));
    let pairs = link_pairs_alpha(facts);
    let base_rev = revision(facts.base_revision.as_deref(), "base", 7);
    let head_rev = revision(facts.head_revision.as_deref(), "head", 9);
    let mut lines = vec![
        format!(
            "# Link-change review ({base_rev} -> {head_rev}, {} commits): {}{} depth-{} production folders and {} changed directed folder pairs ({} symbol/file EdgeDeltas).",
            facts.commits_count,
            folders.len(),
            of_total(folders.len(), facts.total_folders),
            facts.folder_depth,
            pairs.len(),
            facts.edges.len(),
        ),
        "# Tab-separated rows: `folder\\tFOLDER\\tTIER\\tORDER\\tBASE_FILES\\tHEAD_FILES\\tCHANGED_FILES\\tOUT_ADD\\tOUT_REM\\tOUT_MOD\\tIN_ADD\\tIN_REM\\tIN_MOD\\tADD_RT\\tADD_TY\\tADD_CORAL_RT\\tREM_RT\\tREM_TY\\tCORAL_PAIRS` then `pair\\tSRC\\tDST\\tADDED\\tREMOVED\\tMODIFIED\\tADD_RT\\tADD_TY\\tREM_RT\\tREM_TY\\tMOD_RT\\tMOD_TY\\tCONTRACT_MOD\\tROUTE_MOD\\tUSAGE_MOD\\tBASE_RT\\tHEAD_RT\\tUPWARD\\tNEW_CYCLE\\tCORAL\\tDOMINANT\\tBUCKET\\tBY_KIND\\tOPEN`.".to_string(),
    ];
    lines[1].push_str(&format!(
        " OPEN is one place to read (\"@base\": only in the base revision). Ask further, in the repository: archlens-query --repo . --head {} --query '{{\"v\":1,\"steps\":[[\"files\",\"<file>\"],[\"importedBy\"]]}}'",
        facts.head_revision.as_deref().unwrap_or("HEAD"),
    ));
    let sites = pair_sites(facts);
    for r in folders {
        lines.push(format!(
            "folder\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            r.label,
            r.tier,
            r.order,
            r.base_files,
            r.head_files,
            r.changed_files,
            r.out_added,
            r.out_removed,
            r.out_modified,
            r.in_added,
            r.in_removed,
            r.in_modified,
            r.added_runtime,
            r.added_type,
            r.added_coral_runtime,
            r.removed_runtime,
            r.removed_type,
            r.coral_pairs,
        ));
    }
    for p in pairs {
        let open = sites
            .get(&format!("{}\0{}", p.src, p.dst))
            .and_then(|sites| sites.first())
            .map_or_else(
                || "-".to_string(),
                |site| {
                    let base = if site.removed { "@base" } else { "" };
                    format!("{}:{}{base}", site.file, site.line)
                },
            );
        lines.push(format!(
            "pair\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{open}",
            p.src,
            p.dst,
            p.added,
            p.removed,
            p.modified,
            p.added_runtime,
            p.added_type,
            p.removed_runtime,
            p.removed_type,
            p.modified_runtime,
            p.modified_type,
            p.contract_modified,
            p.route_modified,
            p.usage_modified,
            p.base_runtime,
            p.head_runtime,
            flag(p.upward),
            flag(p.new_cycle),
            flag(p.coral),
            p.dominant,
            p.bucket,
            fmt_by_kind(&p.by_kind, &facts.edge_kinds),
        ));
    }
    lines.join("\n") + "\n"
}

pub fn encode_link_changes_cards(facts: &LinkChangesFacts) -> CardBundle {
    let folders = sorted_by(&facts.folders, |a, b| cmp_ci(&a.label, &b.label));
    let mut incident: HashMap<&str, Vec<(&str, &str, &LinkPairFact)>> = folders
        .iter()
        .map(|r| (r.label.as_str(), Vec::new()))
        .collect();
    for p in link_pairs_alpha(facts) {
        if let Some(list) = incident.get_mut(p.src.as_str()) {
            list.push(("out", &p.dst, p));
        }
        if let Some(list) = incident.get_mut(p.dst.as_str()) {
            list.push(("in", &p.src, p));
        }
    }
    let pair_sites: HashMap<String, String> = pair_sites(facts)
        .into_iter()
        .map(|(key, sites)| {
            let top: Vec<String> = sites
                .iter()
                .take(3)
                .map(|site| format!("{}:{}", site.file, site.line))
                .collect();
            (key, top.join(","))
        })
        .collect();

    let mut index = vec![format!(
        "# RV1 folder link-change cards ({}{} folders). Each card: line 1 folder totals, then tab-separated partner rows `DIR\\tPARTNER\\tDELTA\\tBY_KIND\\tFLAGS\\tSITES`.",
        folders.len(),
        of_total(folders.len(), facts.total_folders),
    )];
    let mut cards = IndexMap::new();
    for r in folders {
        let name = &r.label;
        index.push(format!("cards/{name}.txt\t{name}"));
        let mut inc = incident.get(name.as_str()).cloned().unwrap_or_default();
        inc.sort_by(|a, b| {
            b.2.total_changed
                .cmp(&a.2.total_changed)
                .then_with(|| out_first(a.0).cmp(&out_first(b.0)))
                .then_with(|| cmp_ci(a.1, b.1))
        });
        let out_n = inc.iter().filter(|x| x.0 == "out").count();
        let in_n = inc.len() - out_n;
        let mut lines = vec![format!(
            "folder={name} tier={} order={} files={}->{}(~{}) pairs={}(out={out_n},in={in_n},coral={}) added={} removed={} modified={} out=+{}/-{}/~{} in=+{}/-{}/~{} rt=+{}/-{}(coral=+{}) ty=+{}/-{}",
            r.tier,
            r.order,
            r.base_files,
            r.head_files,
            r.changed_files,
            inc.len(),
            r.coral_pairs,
            r.added,
            r.removed,
            r.modified,
            r.out_added,
            r.out_removed,
            r.out_modified,
            r.in_added,
            r.in_removed,
            r.in_modified,
            r.added_runtime,
            r.removed_runtime,
            r.added_coral_runtime,
            r.added_type,
            r.removed_type,
        )];
        for (dir, partner, p) in inc {
            let flags: Vec<&str> = [
                ("upward", p.upward),
                ("newCycle", p.new_cycle),
                ("coral", p.coral),
            ]
            .into_iter()
            .filter(|f| f.1)
            .map(|f| f.0)
            .collect();
            let flags = if flags.is_empty() {
                "-".to_string()
            } else {
                flags.join(",")
            };
            let sites = pair_sites
                .get(&format!("{}\0{}", p.src, p.dst))
                .map_or("-", String::as_str);
            lines.push(format!(
                "{dir}\t{partner}\t{}\t{}\t{flags}\t{sites}",
                fmt_compact_delta(p.added, p.removed, p.modified),
                fmt_compact_kinds(&p.by_kind, &facts.edge_kinds),
            ));
        }
        cards.insert(name.clone(), lines.join("\n") + "\n");
    }
    CardBundle {
        index: index.join("\n") + "\n",
        cards,
    }
}
