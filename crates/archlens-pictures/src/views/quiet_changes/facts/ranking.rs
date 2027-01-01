use crate::facts::{Context, area_of, cmp_ci, cmp_lower, cmp_str};
use std::cmp::Ordering;
use std::collections::HashMap;

use super::super::types::{QuietChangesFacts, QuietFolderFact, QuietUnitFact, TrackSpec};

fn operation_sum(u: &QuietUnitFact) -> u64 {
    u.gates_changed
        + u.writes_changed
        + u.throws_changed
        + u.defaults_changed
        + u.guarded_ops_changed
}

fn class_rank(change_class: &str) -> u8 {
    match change_class {
        "quiet" => 0,
        "both" => 1,
        _ => 2,
    }
}

pub(super) fn rank(context: Context<'_>, mut units: Vec<QuietUnitFact>) -> QuietChangesFacts {
    sort_units(&mut units);
    let all_folders = all_folder_facts(&context, &units);
    let (active, scatter_folders, t2_labelled, t3_labelled) = select_folders(&all_folders);
    let track = |key: &str, sub_key: Option<&str>, label: &str| TrackSpec {
        key: key.to_string(),
        sub_key: sub_key.map(str::to_string),
        label: label.to_string(),
        scale: "sqrt".to_string(),
    };
    let notes = vec![format!(
        "Population: {} changed production callables and classes across {}/{} folders.",
        units.len(),
        active.len(),
        all_folders.len()
    )];
    let audit = context.capture_audit;
    QuietChangesFacts {
        view: "RV2".to_string(),
        base_revision: audit.base_revision,
        head_revision: audit.head_revision,
        commits_count: audit.commits_count,
        decisions_present: true,
        folder_depth: archlens_core::workspace::folders::DEFAULT_FOLDER_DEPTH,
        tracks: vec![
            track("decisionUnits", Some("quietUnits"), "decision shifts"),
            track("gateThrowDefaultDeltas", None, "gate and throw deltas"),
            track("writeDeltas", None, "write deltas"),
            track("contractUnits", Some("removedExports"), "contract breaks"),
        ],
        notes,
        folders: active,
        all_folders,
        scatter_folders,
        t2_labelled,
        t3_labelled,
        units,
    }
}

fn sort_units(units: &mut [QuietUnitFact]) {
    units.sort_by(|a, b| {
        cmp_ci(&a.folder, &b.folder)
            .then_with(|| class_rank(&a.change_class).cmp(&class_rank(&b.change_class)))
            .then_with(|| operation_sum(b).cmp(&operation_sum(a)))
            .then_with(|| b.unchanged_callers.cmp(&a.unchanged_callers))
            .then_with(|| cmp_lower(&a.file, &b.file))
            .then_with(|| a.start_line.cmp(&b.start_line))
            .then_with(|| cmp_str(&a.name, &b.name))
    });
}

fn all_folder_facts(context: &Context<'_>, units: &[QuietUnitFact]) -> Vec<QuietFolderFact> {
    let mut by_folder: HashMap<&str, Vec<&QuietUnitFact>> = HashMap::new();
    for u in units {
        by_folder.entry(&u.folder).or_default().push(u);
    }

    let mut labels: Vec<&String> = context.folder_meta.keys().collect();
    labels.sort_by(|a, b| cmp_ci(a, b));
    labels
        .into_iter()
        .map(|label| {
            let meta = &context.folder_meta[label.as_str()];
            let list = by_folder.get(label.as_str()).map_or(&[][..], Vec::as_slice);
            let count =
                |keep: fn(&QuietUnitFact) -> bool| list.iter().filter(|u| keep(u)).count() as u64;
            let sum = |value: fn(&QuietUnitFact) -> u64| list.iter().map(|u| value(u)).sum::<u64>();
            let quiet_units = count(|u| u.change_class == "quiet");
            let both_units = count(|u| u.change_class == "both");
            let contract_only_units = count(|u| u.change_class == "contract");
            QuietFolderFact {
                label: label.clone(),
                area: area_of(label).to_string(),
                base_files: meta.base_files,
                head_files: meta.head_files,
                changed_files: meta.changed_files,
                changed_lines: meta.changed_lines,
                modified_decls: meta.modified_decls,
                total_units: list.len() as u64,
                quiet_units,
                both_units,
                contract_only_units,
                decision_units: quiet_units + both_units,
                contract_units: both_units + contract_only_units,
                gate_throw_default_deltas: sum(|u| {
                    u.gates_changed + u.throws_changed + u.defaults_changed
                }),
                write_deltas: sum(|u| u.writes_changed),
                guarded_op_deltas: sum(|u| u.guarded_ops_changed),
                removed_exports: count(|u| u.removed_export),
                unchanged_callers: sum(|u| u.unchanged_callers),
                untested_decision_units: count(|u| u.decision_changed && u.test_callers == 0),
            }
        })
        .collect()
}

fn select_folders(
    all_folders: &[QuietFolderFact],
) -> (Vec<QuietFolderFact>, Vec<String>, Vec<String>, Vec<String>) {
    let active = sorted_where(
        all_folders,
        |r| r.total_units > 0,
        |a, b| {
            b.quiet_units
                .cmp(&a.quiet_units)
                .then_with(|| b.decision_units.cmp(&a.decision_units))
                .then_with(|| b.total_units.cmp(&a.total_units))
                .then_with(|| {
                    b.gate_throw_default_deltas
                        .cmp(&a.gate_throw_default_deltas)
                })
                .then_with(|| cmp_lower(&a.label, &b.label))
        },
    );
    let scatter = sorted_where(
        all_folders,
        |r| r.changed_files > 0 || r.total_units > 0,
        |a, b| {
            b.quiet_units
                .cmp(&a.quiet_units)
                .then_with(|| b.total_units.cmp(&a.total_units))
                .then_with(|| b.changed_lines.cmp(&a.changed_lines))
                .then_with(|| cmp_lower(&a.label, &b.label))
        },
    );
    let t2_labelled = first_labels(&scatter, |a, b| {
        let risk =
            |r: &QuietFolderFact| r.quiet_units * 3 + r.both_units * 2 + r.contract_only_units;
        risk(b)
            .cmp(&risk(a))
            .then_with(|| b.changed_lines.cmp(&a.changed_lines))
            .then_with(|| cmp_lower(&a.label, &b.label))
    });
    let t3_labelled = first_labels(&active, |a, b| {
        b.total_units
            .cmp(&a.total_units)
            .then_with(|| b.quiet_units.cmp(&a.quiet_units))
            .then_with(|| cmp_lower(&a.label, &b.label))
    });
    let scatter_folders: Vec<String> = scatter.iter().map(|r| r.label.clone()).collect();
    let active: Vec<QuietFolderFact> = active.into_iter().cloned().collect();
    (active, scatter_folders, t2_labelled, t3_labelled)
}

fn sorted_where(
    all_folders: &[QuietFolderFact],
    keep: fn(&QuietFolderFact) -> bool,
    order: fn(&QuietFolderFact, &QuietFolderFact) -> Ordering,
) -> Vec<&QuietFolderFact> {
    let mut rows: Vec<&QuietFolderFact> = all_folders.iter().filter(|r| keep(r)).collect();
    rows.sort_by(|a, b| order(a, b));
    rows
}

fn first_labels(
    rows: &[&QuietFolderFact],
    order: fn(&QuietFolderFact, &QuietFolderFact) -> Ordering,
) -> Vec<String> {
    let mut rows = rows.to_vec();
    rows.sort_by(|a, b| order(a, b));
    rows.into_iter()
        .take(15)
        .map(|r| r.label.clone())
        .collect::<Vec<_>>()
}
