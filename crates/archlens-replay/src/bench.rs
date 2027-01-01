use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::BufReader;
use std::path::Path;
use std::time::Instant;

use super::{ExportedCapture, read_vm_hwm_kib};
use archlens_analysis::{extract_decisions, extract_execution};
use archlens_core::build_analysis;
use archlens_engine::{resolve_snapshot_tsconfig, to_engine_snapshot};
use archlens_lang_rust::rust::{RustSummaryCache, collect_rust_crate_tree};
use archlens_lang_ts::{collect_typescript_evidence_compact, to_ts_program_input};
use archlens_tsrs::TsProgram;
use archlens_types::{Config, Snapshot};
use serde_json::json;

pub(crate) fn run_rust_graph(
    input_path: &Path,
    out_path: Option<&Path>,
    facts_out: Option<&Path>,
    warm_second: bool,
) {
    let text = fs::read_to_string(input_path).expect("read capture json");
    let cap: ExportedCapture = serde_json::from_str(&text).expect("parse capture json");
    drop(text);
    let inventory = cap
        .snapshot
        .inventory
        .clone()
        .unwrap_or_else(|| cap.snapshot.files.keys().cloned().collect());
    let cache = RustSummaryCache::new();
    let t0 = Instant::now();
    let tree = collect_rust_crate_tree(&cap.snapshot.files, &inventory, Some(&cache))
        .expect("readable Cargo member patterns");
    let cold_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let peak_kib = read_vm_hwm_kib();

    let warm_ms = if warm_second {
        let t1 = Instant::now();
        let _tree2 = collect_rust_crate_tree(&cap.snapshot.files, &inventory, Some(&cache));
        Some(t1.elapsed().as_secs_f64() * 1000.0)
    } else {
        None
    };

    if let Some(p) = out_path {
        let json = serde_json::to_string(&tree).expect("serialize rust crate tree");
        fs::write(p, json).expect("write rust crate tree json");
    }
    if let Some(p) = facts_out {
        let mut lines = Vec::new();
        lines.push(format!(
            "rust-crate-tree workspaces={} crates={} dependencies={} modules={} uses={} limits={}",
            tree.workspaces.len(),
            tree.crates.len(),
            tree.dependencies.len(),
            tree.modules.len(),
            tree.uses.len(),
            tree.limits.len()
        ));
        for c in &tree.crates {
            lines.push(format!("crate {} {} {}", c.id, c.name, c.manifest));
        }
        for d in &tree.dependencies {
            lines.push(format!(
                "dep {} -> {} ({})",
                d.from, d.to, d.dependency_kind
            ));
        }
        for l in &tree.limits {
            lines.push(format!(
                "limit {} {:?} {} {}",
                l.kind, l.line, l.file, l.detail
            ));
        }
        fs::write(p, lines.join("\n") + "\n").expect("write rust facts.txt");
    }

    let summary = json!({
        "workspaces": tree.workspaces.len(),
        "crates": tree.crates.len(),
        "dependencies": tree.dependencies.len(),
        "modules": tree.modules.len(),
        "uses": tree.uses.len(),
        "limits": tree.limits.len(),
        "coldMs": cold_ms,
        "warmMs": warm_ms,
        "peakRssKiB": peak_kib,
    });
    println!("{}", serde_json::to_string(&summary).unwrap());
}

fn run_one_side(
    engine_snap: &archlens_types::EngineSnapshot,
    cap_meta: &Snapshot,
    cfg: &Config,
    rust_files: &BTreeMap<String, String>,
    inventory: &[String],
    rust_cache: &RustSummaryCache,
) -> (usize, usize) {
    let started = Instant::now();
    // Overlap streaming Rust crate-tree extraction in parallel with TypeScript analysis.
    std::thread::scope(|scope| {
        let rust_handle =
            scope.spawn(|| collect_rust_crate_tree(rust_files, inventory, Some(rust_cache)));

        let (tsconfig, captured) = resolve_snapshot_tsconfig(engine_snap, cfg);
        let prog_input =
            to_ts_program_input(engine_snap, if captured { tsconfig } else { None }, true);
        let program = TsProgram::open(&prog_input).expect("open TsProgram");
        drop(prog_input);
        let diags = program.all_diagnostics();
        let bu = program.base_url_compatibility().map(|s| s.to_string());
        let rl = program.resolution_limits();
        let nodes = program.with_session(|session| {
            let ts_out = collect_typescript_evidence_compact(session, engine_snap, diags, bu, rl)
                .expect("TypeScript evidence");
            // Overlap pure `build_analysis` with `extract_execution` + `extract_decisions`.
            std::thread::scope(|inner| {
                let analysis_handle = inner.spawn(|| {
                    build_analysis(&ts_out.evidence, cap_meta, engine_snap, cfg, started)
                });
                let _exec = extract_execution(session, engine_snap, &ts_out.evidence);
                let _dec = extract_decisions(session, &ts_out.evidence);
                analysis_handle.join().expect("analysis thread").nodes.len()
            })
        });
        drop(program);
        let rust_tree = rust_handle
            .join()
            .expect("rust graph thread")
            .expect("readable Cargo member patterns");
        (nodes, rust_tree.modules.len())
    })
}

pub(crate) fn run_bench_facts(input_path: &Path, two_sided: bool) {
    // Stream JSON directly from disk instead of holding the full 104 MB raw JSON string in RAM.
    let file = File::open(input_path).expect("open capture json");
    let mut cap: ExportedCapture =
        serde_json::from_reader(BufReader::with_capacity(256 * 1024, file))
            .expect("parse capture json");
    let inventory = cap
        .snapshot
        .inventory
        .clone()
        .unwrap_or_else(|| cap.snapshot.files.keys().cloned().collect());

    let rust_cache = RustSummaryCache::new();
    let sides = if two_sided { 2 } else { 1 };
    let t0 = Instant::now();

    // Extract Rust-only files once so `cap.snapshot.files` can be released immediately after building `engine_snap`.
    let rust_files: BTreeMap<String, String> = cap
        .snapshot
        .files
        .iter()
        .filter(|(k, _)| {
            let lower = k.to_ascii_lowercase();
            lower.ends_with(".rs") || *k == "Cargo.toml" || k.ends_with("/Cargo.toml")
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();

    let engine_snap = to_engine_snapshot(&cap.snapshot, &cap.config);
    cap.snapshot.files.clear();

    let (last_nodes, last_rust_mods) = if two_sided {
        // Run both sides concurrently via `std::thread::scope` sharing `RustSummaryCache`.
        std::thread::scope(|scope| {
            let h1 = scope.spawn(|| {
                archlens_tsrs::with_ts_stack(|| {
                    run_one_side(
                        &engine_snap,
                        &cap.snapshot,
                        &cap.config,
                        &rust_files,
                        &inventory,
                        &rust_cache,
                    )
                })
            });
            let h2 = scope.spawn(|| {
                archlens_tsrs::with_ts_stack(|| {
                    run_one_side(
                        &engine_snap,
                        &cap.snapshot,
                        &cap.config,
                        &rust_files,
                        &inventory,
                        &rust_cache,
                    )
                })
            });
            let _ = h1.join().expect("side 1");
            h2.join().expect("side 2")
        })
    } else {
        run_one_side(
            &engine_snap,
            &cap.snapshot,
            &cap.config,
            &rust_files,
            &inventory,
            &rust_cache,
        )
    };
    let wall_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let peak_kib = read_vm_hwm_kib();
    println!(
        "{}",
        serde_json::to_string(&json!({
            "sides": sides,
            "wallMs": wall_ms,
            "peakRssKiB": peak_kib,
            "nodes": last_nodes,
            "rustModules": last_rust_mods,
        }))
        .unwrap()
    );
}
