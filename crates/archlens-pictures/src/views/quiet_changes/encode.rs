use crate::encode::{clean_tab, flag, fmt_compact_delta, revision, sorted_by};
use crate::facts::{cmp_ci, cmp_str};
use crate::model::CardBundle;
use archlens_core::js::to_lower_case;
use indexmap::IndexMap;
use std::collections::HashMap;

use super::types::{QuietChangesFacts, QuietUnitFact};

/// `list.filter(([, v]) => v > 0).map(([s, v]) => s:v)`, or `-` when nothing is left.
fn positive_counts(counts: &[(&str, u64)]) -> String {
    let parts: Vec<String> = counts
        .iter()
        .filter(|(_, v)| *v > 0)
        .map(|(s, v)| format!("{s}:{v}"))
        .collect();
    if parts.is_empty() {
        "-".to_string()
    } else {
        parts.join(",")
    }
}

pub fn unit_sites(u: &QuietUnitFact) -> String {
    let mut details: Vec<_> = u.details.iter().collect();
    details.sort_by(|a, b| {
        a.kind
            .starts_with("caller:")
            .cmp(&b.kind.starts_with("caller:"))
            .then_with(|| (a.file != u.file).cmp(&(b.file != u.file)))
            .then_with(|| cmp_ci(&a.file, &b.file))
            .then_with(|| a.line.cmp(&b.line))
    });
    let mut sites: Vec<(&str, u32)> = vec![(&u.file, u.start_line)];
    for d in details {
        if !sites.contains(&(d.file.as_str(), d.line)) {
            sites.push((&d.file, d.line));
            if sites.len() == 3 {
                break;
            }
        }
    }
    let sites: Vec<String> = sites.iter().map(|(f, ln)| format!("{f}:{ln}")).collect();
    sites.join(",")
}

pub fn encode_quiet_changes_text(facts: &QuietChangesFacts) -> String {
    let folders = sorted_by(&facts.all_folders, |a, b| cmp_ci(&a.label, &b.label));
    let units = sorted_by(&facts.units, |a, b| {
        cmp_ci(&a.folder, &b.folder)
            .then_with(|| cmp_str(&to_lower_case(&a.file), &to_lower_case(&b.file)))
            .then_with(|| a.start_line.cmp(&b.start_line))
            .then_with(|| cmp_str(&to_lower_case(&a.name), &to_lower_case(&b.name)))
            .then_with(|| cmp_str(&a.id, &b.id))
    });
    let base_rev = revision(facts.base_revision.as_deref(), "base", 7);
    let head_rev = revision(facts.head_revision.as_deref(), "head", 9);
    let mut lines = vec![
        format!(
            "# Quiet-behaviour change review ({base_rev} -> {head_rev}, decisions.base & decisions.head present): {} changed production functions/methods/constructors and classes across {}/{} folders.",
            units.len(),
            facts.folders.len(),
            folders.len(),
        ),
        "# Tab-separated rows: `folder\\tFOLDER\\tBASE_FILES\\tHEAD_FILES\\tCHANGED_FILES\\tCHANGED_LINES\\tMODIFIED_DECLS\\tTOTAL_UNITS\\tQUIET_UNITS\\tBOTH_UNITS\\tCONTRACT_ONLY_UNITS\\tGATE_THROW_DELTAS\\tWRITE_DELTAS\\tGUARDED_OP_DELTAS\\tREMOVED_EXPORTS\\tUNCHANGED_CALLERS\\tUNTESTED_DEC_UNITS` then `unit\\tFOLDER\\tNAME\\tKIND\\tSTATUS\\tCHANGE_CLASS\\tEXPORTED\\tFILE:START-END\\tGATES_ADD\\tGATES_REM\\tGATES_MOD\\tGUARDED_OPS\\tWRITES\\tTHROWS\\tDEFAULTS\\tSHAPE_CHG\\tAPI_CHG\\tREM_EXPORT\\tCONTRACT_EDGES\\tUNCHG_CALLERS\\tPROD_CALLERS\\tTEST_CALLERS\\tID`.".to_string(),
    ];
    for r in folders {
        lines.push(format!(
            "folder\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            r.label,
            r.base_files,
            r.head_files,
            r.changed_files,
            r.changed_lines,
            r.modified_decls,
            r.total_units,
            r.quiet_units,
            r.both_units,
            r.contract_only_units,
            r.gate_throw_default_deltas,
            r.write_deltas,
            r.guarded_op_deltas,
            r.removed_exports,
            r.unchanged_callers,
            r.untested_decision_units,
        ));
    }
    for u in units {
        lines.push(format!(
            "unit\t{}\t{}\t{}\t{}\t{}\t{}\t{}:{}-{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            u.folder,
            clean_tab(&u.name),
            u.unit_kind,
            u.status,
            u.change_class,
            flag(u.exported),
            u.file,
            u.start_line,
            u.end_line,
            u.gates_added,
            u.gates_removed,
            u.gates_modified,
            u.guarded_ops_changed,
            u.writes_changed,
            u.throws_changed,
            u.defaults_changed,
            flag(u.decision_shape_changed),
            flag(u.api_changed),
            flag(u.removed_export),
            u.contract_edges,
            u.unchanged_callers,
            u.prod_callers,
            u.test_callers,
            u.id,
        ));
    }
    lines.join("\n") + "\n"
}

pub fn encode_quiet_changes_cards(facts: &QuietChangesFacts) -> CardBundle {
    let folders = sorted_by(&facts.all_folders, |a, b| cmp_ci(&a.label, &b.label));
    let mut by_folder: HashMap<&str, Vec<&QuietUnitFact>> = folders
        .iter()
        .map(|r| (r.label.as_str(), Vec::new()))
        .collect();
    for u in &facts.units {
        if let Some(list) = by_folder.get_mut(u.folder.as_str()) {
            list.push(u);
        }
    }
    let mut index = vec![format!(
        "# RV2 quiet-behaviour & contract cards ({} folders; {} with changed units). Each card: line 1 folder totals, then tab-separated unit rows `unit\\tNAME\\tKIND:STATUS\\tCHANGES\\tGATES\\tOPS\\tCALLERS\\tSITES`.",
        folders.len(),
        facts.folders.len(),
    )];
    let mut cards = IndexMap::new();
    for r in folders {
        let name = &r.label;
        index.push(format!("cards/{name}.txt\t{name}"));
        let mut lines = vec![format!(
            "folder={name} base_files={} head_files={} changed_files={} changed_lines={} modified_decls={} total_units={} quiet_units={} both_units={} contract_only_units={} gate_throw_deltas={} write_deltas={} guarded_op_deltas={} removed_exports={} unchanged_callers={} untested_decision_units={}",
            r.base_files,
            r.head_files,
            r.changed_files,
            r.changed_lines,
            r.modified_decls,
            r.total_units,
            r.quiet_units,
            r.both_units,
            r.contract_only_units,
            r.gate_throw_default_deltas,
            r.write_deltas,
            r.guarded_op_deltas,
            r.removed_exports,
            r.unchanged_callers,
            r.untested_decision_units,
        )];
        for &u in by_folder.get(name.as_str()).into_iter().flatten() {
            let mut changes = vec![u.change_class.as_str()];
            for (label, on) in [
                ("exported", u.exported),
                ("shape", u.decision_shape_changed),
                ("api", u.api_changed),
                ("removedExport", u.removed_export),
            ] {
                if on {
                    changes.push(label);
                }
            }
            let gates = if u.gates_changed != 0 {
                format!(
                    "gates:{}",
                    fmt_compact_delta(u.gates_added, u.gates_removed, u.gates_modified)
                )
            } else {
                "-".to_string()
            };
            let ops = positive_counts(&[
                ("guarded", u.guarded_ops_changed),
                ("write", u.writes_changed),
                ("throw", u.throws_changed),
                ("default", u.defaults_changed),
            ]);
            let callers = positive_counts(&[
                ("unchg", u.unchanged_callers),
                ("prod", u.prod_callers),
                ("test", u.test_callers),
                ("contract", u.contract_edges),
            ]);
            lines.push(format!(
                "unit\t{}\t{}:{}\t{}\t{gates}\t{ops}\t{callers}\t{}",
                clean_tab(&u.name),
                u.unit_kind,
                u.status,
                changes.join(","),
                unit_sites(u),
            ));
        }
        cards.insert(name.clone(), lines.join("\n") + "\n");
    }
    CardBundle {
        index: index.join("\n") + "\n",
        cards,
    }
}
