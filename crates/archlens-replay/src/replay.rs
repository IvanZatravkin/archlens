mod evidence_rows;
mod invariants;
mod rows;

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::time::Instant;

use archlens_analysis::{
    DecisionNormalisedOutput, ExecutionNormalisedOutput, extract_decisions, extract_execution,
    normalise_decision, normalise_execution,
};
use archlens_core::build_analysis;
use archlens_core::model::Analysis;
use archlens_engine::{resolve_snapshot_tsconfig, to_engine_snapshot};
use archlens_lang_ts::{collect_typescript_evidence, to_ts_program_input};
use archlens_tsrs::{TsProgram, producer_identity};
use archlens_types::EngineSnapshot;
use archlens_types::ts_types::TypeScriptCollectionOutput;
use serde_json::{Value, json};

use crate::synthetic::{ReplayFixtures, SyntheticReportOutput, run_synthetic_report_proof};

use super::ExportedCapture;

struct ReplayTimings {
    wall_ms: f64,
    program_open_ms: f64,
    ts_ev_ms: f64,
    analysis_ms: f64,
    exec_ms: f64,
    dec_ms: f64,
    report_ms: f64,
}

struct ReplayCollectionTimings {
    ts_ev_ms: f64,
    analysis_ms: f64,
    exec_ms: f64,
    dec_ms: f64,
    report_ms: f64,
}

struct ReplayCollection {
    typescript: TypeScriptCollectionOutput,
    analysis: Analysis,
    execution: ExecutionNormalisedOutput,
    decisions: DecisionNormalisedOutput,
    report: SyntheticReportOutput,
    timings: ReplayCollectionTimings,
}

struct ReplayMeasurement<'a> {
    timings: &'a ReplayTimings,
    process_peak_kib: u64,
}

struct ReplayStats<'a> {
    ref_name: &'a str,
    revision: Option<&'a str>,
    fingerprint: &'a str,
    counts: BTreeMap<String, usize>,
    violations: &'a [String],
    digest: String,
    measurement: ReplayMeasurement<'a>,
    nodes: usize,
    edges: usize,
    diagnostics: usize,
    invariant_summary: Value,
}

pub(crate) fn run(
    input_path: &Path,
    out_dir: &Path,
    ref_name: &str,
    fixtures_path: Option<&Path>,
    project: Option<String>,
) {
    let fixtures = read_fixtures(fixtures_path);
    let mut cap = read_capture(input_path, project);
    let t0 = Instant::now();
    let engine_snap = to_engine_snapshot(&cap.snapshot, &cap.config);
    // `build_analysis` reads file texts from `engine_snap`; release raw capture file texts immediately.
    cap.snapshot.files.clear();
    let (tsconfig, captured) = resolve_snapshot_tsconfig(&engine_snap, &cap.config);
    if cap.config.project.is_some() && !captured {
        panic!(
            "Project config not present in snapshot: {:?}",
            cap.config.project
        );
    }
    let effective_tsconfig = if captured { tsconfig } else { None };
    let prog_input = to_ts_program_input(&engine_snap, effective_tsconfig, true);
    let t_open0 = Instant::now();
    let program = TsProgram::open(&prog_input).expect("open TsProgram");
    drop(prog_input);
    let program_open_ms = t_open0.elapsed().as_secs_f64() * 1000.0;

    let ReplayCollection {
        typescript: ts_out,
        analysis,
        execution: exec_out,
        decisions: dec_out,
        report: report_out,
        timings: session_timings,
    } = collect_replay_outputs(&program, &engine_snap, &cap, t0, &fixtures);
    drop(program);
    let wall_ms = t0.elapsed().as_secs_f64() * 1000.0;

    let root = out_dir.join(format!("{ref_name}-candidate"));
    let _ = fs::remove_dir_all(&root);
    let mut rows = rows::RowWriter::new(root.clone());
    let digest = rows::emit_digest_rows(&mut rows, &ts_out, &exec_out, &dec_out, &report_out);
    let evidence =
        evidence_rows::emit_evidence_rows(&mut rows, &ts_out, &analysis, &exec_out, &dec_out);
    let mut violations = evidence.violations;
    let invariant_summary = invariants::check_invariants(
        &fixtures,
        &ts_out,
        &evidence.unresolved_indices,
        &mut violations,
    );
    let counts = rows.finish();

    let timings = ReplayTimings {
        wall_ms,
        program_open_ms,
        ts_ev_ms: session_timings.ts_ev_ms,
        analysis_ms: session_timings.analysis_ms,
        exec_ms: session_timings.exec_ms,
        dec_ms: session_timings.dec_ms,
        report_ms: session_timings.report_ms,
    };
    let peak_kib = super::read_vm_hwm_kib();
    write_stats(
        &root,
        ReplayStats {
            ref_name,
            revision: cap.snapshot.revision.as_deref(),
            fingerprint: &engine_snap.fingerprint,
            counts,
            violations: &violations,
            digest,
            measurement: ReplayMeasurement {
                timings: &timings,
                process_peak_kib: peak_kib,
            },
            nodes: analysis.nodes.len(),
            edges: analysis.edges.len(),
            diagnostics: analysis.diagnostics.len(),
            invariant_summary,
        },
    );
    print_summary(ref_name, &timings, peak_kib, &analysis, violations.len());
}

fn read_fixtures(fixtures_path: Option<&Path>) -> ReplayFixtures {
    match fixtures_path {
        Some(path) => {
            let raw = fs::read_to_string(path)
                .unwrap_or_else(|e| panic!("Cannot read replay fixtures {}: {e}", path.display()));
            serde_json::from_str(&raw)
                .unwrap_or_else(|e| panic!("Cannot parse replay fixtures {}: {e}", path.display()))
        }
        None => ReplayFixtures::default(),
    }
}

fn read_capture(input_path: &Path, project: Option<String>) -> ExportedCapture {
    let text = fs::read_to_string(input_path).expect("read exported capture");
    let mut cap: ExportedCapture = serde_json::from_str(&text).expect("parse exported capture");
    drop(text);
    if let Some(proj) = project {
        cap.config.project = Some(proj);
    }
    cap
}

fn collect_replay_outputs(
    program: &TsProgram,
    engine_snap: &EngineSnapshot,
    cap: &ExportedCapture,
    t0: Instant,
    fixtures: &ReplayFixtures,
) -> ReplayCollection {
    let diagnostics = program.all_diagnostics();
    let base_url_compat = program.base_url_compatibility().map(|s| s.to_string());
    let res_limits = program.resolution_limits();

    program.with_session(|session| {
        let te0 = Instant::now();
        let ts_out = collect_typescript_evidence(
            session,
            engine_snap,
            diagnostics,
            base_url_compat,
            res_limits,
        )
        .expect("TypeScript evidence");
        let ts_ev_ms = te0.elapsed().as_secs_f64() * 1000.0;

        let ta0 = Instant::now();
        let analysis = build_analysis(
            &ts_out.evidence,
            &cap.snapshot,
            engine_snap,
            &cap.config,
            t0,
        );
        let analysis_ms = ta0.elapsed().as_secs_f64() * 1000.0;

        let tx0 = Instant::now();
        let exec_snap = extract_execution(session, engine_snap, &ts_out.evidence);
        let exec_out = normalise_execution(&exec_snap, &ts_out.entities, &ts_out.relations);
        let exec_ms = tx0.elapsed().as_secs_f64() * 1000.0;

        let td0 = Instant::now();
        let dec_snap = extract_decisions(session, &ts_out.evidence);
        let dec_out = normalise_decision(&dec_snap, &ts_out.entities, &ts_out.relations);
        let dec_ms = td0.elapsed().as_secs_f64() * 1000.0;

        let r0 = Instant::now();
        let report_out = run_synthetic_report_proof(
            engine_snap,
            &analysis,
            Some(&exec_out.snapshot),
            Some(&dec_out.snapshot),
            Some(session),
            fixtures,
        );
        let report_ms = r0.elapsed().as_secs_f64() * 1000.0;
        ReplayCollection {
            typescript: ts_out,
            analysis,
            execution: exec_out,
            decisions: dec_out,
            report: report_out,
            timings: ReplayCollectionTimings {
                ts_ev_ms,
                analysis_ms,
                exec_ms,
                dec_ms,
                report_ms,
            },
        }
    })
}

fn write_stats(root: &Path, replay_stats: ReplayStats<'_>) {
    let stats = json!({
        "producer": producer_identity(),
        "ref": replay_stats.ref_name,
        "revision": replay_stats.revision,
        "fingerprint": replay_stats.fingerprint,
        "counts": replay_stats.counts,
        "violations": replay_stats.violations,
        "digest": replay_stats.digest,
        "measurement": {
            "wallMs": replay_stats.measurement.timings.wall_ms,
            "programOpenMs": replay_stats.measurement.timings.program_open_ms,
            "tsEvidenceMs": replay_stats.measurement.timings.ts_ev_ms,
            "analysisMs": replay_stats.measurement.timings.analysis_ms,
            "executionMs": replay_stats.measurement.timings.exec_ms,
            "decisionMs": replay_stats.measurement.timings.dec_ms,
            "reportMs": replay_stats.measurement.timings.report_ms,
            "processPeakKiB": replay_stats.measurement.process_peak_kib,
            "rssKiB": super::read_vm_rss_kib(),
        },
        "nodes": replay_stats.nodes,
        "edges": replay_stats.edges,
        "diagnostics": replay_stats.diagnostics,
        "invariants": replay_stats.invariant_summary,
    });
    fs::write(
        root.join("stats.json"),
        serde_json::to_string_pretty(&stats).unwrap(),
    )
    .expect("write stats.json");
}

fn print_summary(
    ref_name: &str,
    timings: &ReplayTimings,
    peak_kib: u64,
    analysis: &Analysis,
    violation_count: usize,
) {
    println!(
        "REPLAY {} wall={:.1}ms (open={:.0} ev={:.0} an={:.0} ex={:.0} dec={:.0} rep={:.0}) peakRSS={}MiB nodes={} edges={} violations={}",
        ref_name,
        timings.wall_ms,
        timings.program_open_ms,
        timings.ts_ev_ms,
        timings.analysis_ms,
        timings.exec_ms,
        timings.dec_ms,
        timings.report_ms,
        peak_kib / 1024,
        analysis.nodes.len(),
        analysis.edges.len(),
        violation_count
    );
}
