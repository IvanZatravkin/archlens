use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::PathBuf;

use archlens_analysis::{DecisionNormalisedOutput, ExecutionNormalisedOutput};
use archlens_core::model::{ExecutionSnapshot, ExtensionNormalised, FlowSnapshot};
use archlens_types::ts_types::{EngineRelation, TypeScriptCollectionOutput, TypeScriptProbes};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::synthetic::SyntheticReportOutput;

pub(super) struct RowWriter {
    root: PathBuf,
    files: HashMap<String, BufWriter<File>>,
    counts: BTreeMap<String, usize>,
}

impl RowWriter {
    pub(super) fn new(root: PathBuf) -> Self {
        fs::create_dir_all(&root).expect("create replay output directory");
        Self {
            root,
            files: HashMap::new(),
            counts: BTreeMap::new(),
        }
    }

    pub(super) fn emit(&mut self, family: &str, key: Value, value: Value) {
        let writer = self.files.entry(family.to_string()).or_insert_with(|| {
            let path = self.root.join(format!("{family}.rows"));
            BufWriter::with_capacity(262_144, File::create(path).expect("create .rows file"))
        });
        let row = json!([key, value]);
        serde_json::to_writer(&mut *writer, &row).expect("write row json");
        writer.write_all(b"\n").expect("write newline");
        *self.counts.entry(family.to_string()).or_insert(0) += 1;
    }

    pub(super) fn finish(mut self) -> BTreeMap<String, usize> {
        for writer in self.files.values_mut() {
            writer.flush().expect("flush .rows file");
        }
        self.counts
    }
}

pub(super) fn emit_digest_rows(
    rows: &mut RowWriter,
    ts_out: &TypeScriptCollectionOutput,
    exec_out: &ExecutionNormalisedOutput,
    dec_out: &DecisionNormalisedOutput,
    report_out: &SyntheticReportOutput,
) -> String {
    let mut hasher = Sha256::new();
    emit_probe_rows(rows, &ts_out.probes);
    emit_extension_tables(rows, &exec_out.snapshot, &dec_out.snapshot, &mut hasher);
    emit_normalized_extension_rows(
        rows,
        &ts_out.relations,
        &exec_out.normalised,
        &dec_out.normalised,
        &mut hasher,
    );
    emit_extension_limits(rows, exec_out, dec_out);
    let rep_val = serde_json::to_value(report_out).unwrap();
    emit_report_rows(rows, &rep_val, &mut hasher);
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn emit_probe_rows(rows: &mut RowWriter, probes: &TypeScriptProbes) {
    for ((file, start, end), ty_text) in &probes.type_rows {
        rows.emit("type", json!([file, start, end]), json!(ty_text));
    }
    for ((file, start, end), target) in &probes.selected_rows {
        let val = match target {
            Some((tf, ts, te)) => json!([tf, ts, te]),
            None => Value::Null,
        };
        rows.emit("selected", json!([file, start, end]), val);
    }
}

fn include_digest(hasher: &mut Sha256, value: &Value) {
    hasher.update(serde_json::to_string(value).unwrap().as_bytes());
    hasher.update(b"\n");
}

fn emit_extension_tables(
    rows: &mut RowWriter,
    execution: &ExecutionSnapshot,
    decision: &FlowSnapshot,
    hasher: &mut Sha256,
) {
    let exec_val = serde_json::to_value(execution).unwrap();
    emit_extension_table(rows, "execution", &exec_val, hasher);
    let dec_val = serde_json::to_value(decision).unwrap();
    emit_extension_table(rows, "decision", &dec_val, hasher);
}

fn emit_extension_table(rows: &mut RowWriter, name: &str, snap_val: &Value, hasher: &mut Sha256) {
    rows.emit(
        "raw-extension",
        json!([name]),
        json!({ "schemaVersion": 1 }),
    );
    include_digest(hasher, &json!([name, { "schemaVersion": 1 }]));
    if let Some(obj) = snap_val.as_object() {
        for (field, val) in obj {
            if let Some(arr) = val.as_array() {
                rows.emit(name, json!([field, "count"]), json!(arr.len()));
                rows.emit(
                    "raw-extension",
                    json!([name, field, "count"]),
                    json!(arr.len()),
                );
                include_digest(hasher, &json!([field, arr.len()]));
                for (i, item) in arr.iter().enumerate() {
                    let id_part = item.get("id").cloned().unwrap_or_else(|| json!(i));
                    let loc = item.get("location").cloned().unwrap_or(Value::Null);
                    let owner = item.get("ownerId").cloned().unwrap_or(Value::Null);
                    let key = json!([field, id_part, loc, owner]);
                    let rec = json!([i, item]);
                    include_digest(hasher, &json!([key, rec]));
                    rows.emit(name, key.clone(), rec.clone());
                    rows.emit(
                        "raw-extension",
                        json!([name, field, id_part, loc, owner]),
                        rec,
                    );
                }
            } else if field == "functions"
                && let Some(map) = val.as_object()
            {
                rows.emit(name, json!([field, "count"]), json!(map.len()));
                rows.emit(
                    "raw-extension",
                    json!([name, field, "count"]),
                    json!(map.len()),
                );
                include_digest(hasher, &json!([field, map.len()]));
                for (i, (k, item)) in map.iter().enumerate() {
                    let loc = item.get("location").cloned().unwrap_or(Value::Null);
                    let owner = item.get("ownerId").cloned().unwrap_or(Value::Null);
                    let key = json!([field, k, loc, owner]);
                    let rec = json!([i, item]);
                    include_digest(hasher, &json!([key, rec]));
                    rows.emit(name, key, rec.clone());
                    rows.emit("raw-extension", json!([name, field, k, loc, owner]), rec);
                }
            } else {
                rows.emit(name, json!([field, "count"]), json!(1));
                rows.emit("raw-extension", json!([name, field, "count"]), json!(1));
                let key = json!([field, 0, Value::Null, Value::Null]);
                let rec = json!([0, val]);
                include_digest(hasher, &json!([key, rec]));
                rows.emit(name, key, rec.clone());
                rows.emit(
                    "raw-extension",
                    json!([name, field, 0, Value::Null, Value::Null]),
                    rec,
                );
            }
        }
    }
}

fn emit_normalized_extension_rows(
    rows: &mut RowWriter,
    base_relations: &[EngineRelation],
    execution: &ExtensionNormalised,
    decision: &ExtensionNormalised,
    hasher: &mut Sha256,
) {
    let all_ext_entities: Vec<_> = execution
        .entities
        .iter()
        .chain(decision.entities.iter())
        .collect();
    rows.emit(
        "normalized-extension",
        json!("inventory"),
        json!(all_ext_entities.len()),
    );
    for (i, entity) in all_ext_entities.iter().enumerate() {
        let ev = serde_json::to_value(entity).unwrap();
        include_digest(hasher, &ev);
        rows.emit(
            "normalized-extension",
            json!([entity.subkind, entity.id, entity.location]),
            json!([i, ev]),
        );
    }

    // The reference takes its links from the merged graph, which lists relations by source: each
    // source where it first appears among all relations, its relations in the order provided.
    let added = || execution.relations.iter().chain(decision.relations.iter());
    let mut source_rank: HashMap<&str, usize> = HashMap::new();
    for rel in base_relations.iter().chain(added()) {
        let next = source_rank.len();
        source_rank.entry(rel.from.as_str()).or_insert(next);
    }
    let mut by_source: Vec<_> = added().collect();
    by_source.sort_by_key(|rel| source_rank[rel.from.as_str()]);

    let mut link_count = 0usize;
    for rel in by_source {
        let rv = serde_json::to_value(rel).unwrap();
        include_digest(hasher, &rv);
        let is_ext_link = rel.kind == "extension-link"
            || (rel.kind == "contains"
                && (rel.from.starts_with("typescript:extension:")
                    || rel
                        .to
                        .as_deref()
                        .is_some_and(|t| t.starts_with("typescript:extension:"))));
        if is_ext_link {
            let role = rel
                .attrs
                .as_ref()
                .and_then(|a| a.get("role"))
                .cloned()
                .unwrap_or(Value::Null);
            rows.emit(
                "link",
                json!([rel.kind, rel.from, rel.to, role, rel.location]),
                json!([link_count, rv]),
            );
            link_count += 1;
        }
    }
    rows.emit("link", json!("inventory"), json!(link_count));
}

fn emit_extension_limits(
    rows: &mut RowWriter,
    exec_out: &ExecutionNormalisedOutput,
    dec_out: &DecisionNormalisedOutput,
) {
    for (idx, (norm, scopes)) in [
        (&exec_out.normalised, &exec_out.limit_scopes),
        (&dec_out.normalised, &dec_out.limit_scopes),
    ]
    .into_iter()
    .enumerate()
    {
        rows.emit(
            "extension-limit",
            json!([idx, "inventory"]),
            json!([norm.families, norm.limits.len()]),
        );
        for (i, lim) in norm.limits.iter().enumerate() {
            let scope = scopes
                .get(i)
                .and_then(|s| s.as_deref())
                .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                .unwrap_or(Value::Null);
            rows.emit(
                "extension-limit",
                json!([idx, lim.kind, lim.location]),
                json!([i, lim, scope]),
            );
        }
    }
}

fn emit_report_rows(rows: &mut RowWriter, report_out: &Value, hasher: &mut Sha256) {
    if let Some(obj) = report_out.as_object() {
        for (key, value) in obj {
            include_digest(hasher, &json!([key, value]));
            rows.emit("report", json!(key), value.clone());
        }
    }
}
