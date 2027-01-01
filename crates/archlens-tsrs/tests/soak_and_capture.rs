//! Integration tests that read exported frozen captures and run the 100-cycle TsProgram drop soak.
//! Kept in `tests/` so `crates/archlens-tsrs/src/` remains strictly pure (zero `std::fs`).

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use archlens_tsrs::TsProgram;
use archlens_types::{ModuleTargetState, SyntaxKind, TsProgramInput};
use serde_json::Value;

fn load_exported_capture(path: &Path) -> TsProgramInput {
    let text = fs::read_to_string(path).expect("read exported frozen capture JSON");
    let root: Value = serde_json::from_str(&text).expect("parse capture JSON");
    let snap = root.get("snapshot").expect("snapshot object");
    let mut files = BTreeMap::new();
    for (k, v) in snap
        .get("files")
        .and_then(|f| f.as_object())
        .expect("snapshot.files")
    {
        if let Some(s) = v.as_str() {
            files.insert(k.clone(), s.to_string());
        }
    }
    let tsconfig = if files.contains_key("tsconfig.json") {
        Some("tsconfig.json".to_string())
    } else if files.contains_key("jsconfig.json") {
        Some("jsconfig.json".to_string())
    } else {
        None
    };
    TsProgramInput {
        files,
        tsconfig,
        review: true,
        ..TsProgramInput::default()
    }
}

fn read_vm_rss_kib() -> Option<u64> {
    let status = fs::read_to_string("/proc/self/status").ok()?;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            let num = rest.split_whitespace().next()?;
            return num.parse::<u64>().ok();
        }
    }
    None
}

fn read_vm_hwm_kib() -> Option<u64> {
    let status = fs::read_to_string("/proc/self/status").ok()?;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmHWM:") {
            let num = rest.split_whitespace().next()?;
            return num.parse::<u64>().ok();
        }
    }
    None
}

#[test]
#[ignore]
fn reference_lane_real_capture() {
    let fixture_path = std::env::var("ARCHLENS_CAPTURE_FIXTURE")
        .expect("Set ARCHLENS_CAPTURE_FIXTURE to a JSON fixture file outside Git");
    let fixture_text = fs::read_to_string(&fixture_path)
        .unwrap_or_else(|e| panic!("Missing capture fixture at {fixture_path}: {e}"));
    let fixture: Value = serde_json::from_str(&fixture_text).expect("parse capture fixture JSON");
    let input_path = fixture["inputPath"].as_str().expect("fixture.inputPath");
    let cli_path = fixture["cliPath"].as_str().expect("fixture.cliPath");
    let specifier = fixture["specifier"].as_str().expect("fixture.specifier");
    let target_path = fixture["targetPath"].as_str().expect("fixture.targetPath");

    let path = Path::new(input_path);
    assert!(
        path.exists(),
        "Missing exported capture at {}",
        path.display()
    );
    let input = load_exported_capture(path);
    let program = TsProgram::open(&input).expect("open capture TsProgram");
    assert!(program.user_file_count() > 0);
    program.with_session(|s| {
        let cli_file = s.file_for_path(cli_path).expect("cli_path in program");
        let nodes = s.ast().collect_preorder(cli_file);
        let mut resolved = false;
        for &n in &nodes {
            if s.read().node_kind(n) == SyntaxKind::ImportDeclaration
                && let Some(lit) = s.ast().node_import_export_specifier(n)
                && s.read().node_literal_text(lit).as_deref() == Some(specifier)
            {
                let target = s.resolution_of(lit);
                assert_eq!(target.state, ModuleTargetState::Internal);
                assert_eq!(target.file.as_deref(), Some(target_path));
                resolved = true;
            }
        }
        assert!(
            resolved,
            "Workspace package {specifier} must resolve to {target_path}"
        );
    });
}

#[test]
#[ignore]
fn program_drop_soak() {
    // Late-growth limit per dropped program (absolute MiB/cycle).
    // Upstream `tsrs_ast` `identifier.rs` `SOURCE_TEXTS` slots are never reused across drops,
    // so long-lived hosts must run each analysis in a short-lived worker subprocess.
    const MAX_SLOPE_MIB_PER_CYCLE: f64 = 0.5;
    let capture_path = std::env::var("ARCHLENS_SOAK_INPUT")
        .expect("Set ARCHLENS_SOAK_INPUT to a capture JSON file outside Git");
    let cycles: usize = std::env::var("ARCHLENS_SOAK_CYCLES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(100);
    assert!(
        cycles >= 100,
        "ARCHLENS_SOAK_CYCLES must be >= 100 to compute the cycles 50-100 late-growth slope (got {cycles})"
    );
    let path = Path::new(&capture_path);
    assert!(
        path.exists(),
        "Missing soak input capture at {}",
        path.display()
    );
    let input = load_exported_capture(path);
    let mut rss_by_cycle: Vec<u64> = Vec::with_capacity(cycles);
    for cycle in 1..=cycles {
        let program = TsProgram::open(&input).expect("open TsProgram in soak cycle");
        let extracted_exports = program.with_session(|s| {
            let mut count = 0usize;
            for fid in s.user_files() {
                if let Some(msym) = s.symbols().module_symbol(fid) {
                    count += s.symbols().exports_of_module(msym).len();
                }
            }
            count
        });
        assert!(extracted_exports > 0, "cycle {cycle}: extracted 0 exports");
        drop(program);
        let rss = read_vm_rss_kib().unwrap_or(0);
        let hwm = read_vm_hwm_kib().unwrap_or(0);
        if cycles <= 25 || cycle <= 5 || cycle % 10 == 0 || cycle == cycles {
            eprintln!(
                "soak cycle {cycle:03}/{cycles}: exports={extracted_exports} VmRSS={} MiB VmHWM={} MiB",
                rss / 1024,
                hwm / 1024
            );
        }
        rss_by_cycle.push(rss);
    }
    let cycle2 = rss_by_cycle[1];
    let cycle20 = rss_by_cycle[19];
    let ratio = if cycle2 > 0 {
        (cycle20 as f64) / (cycle2 as f64)
    } else {
        1.0
    };
    eprintln!(
        "soak summary ({}): cycle2={} MiB cycle20={} MiB ratio={ratio:.3}x (info only)",
        path.file_name().and_then(|n| n.to_str()).unwrap_or(""),
        cycle2 / 1024,
        cycle20 / 1024
    );
    let ys: Vec<f64> = rss_by_cycle[49..100]
        .iter()
        .map(|&k| (k as f64) / 1024.0)
        .collect();
    let n = ys.len() as f64;
    let x_mean = (50.0 + 100.0) / 2.0;
    let y_mean = ys.iter().sum::<f64>() / n;
    let mut num = 0.0;
    let mut den = 0.0;
    for (i, &y) in ys.iter().enumerate() {
        let x = (50 + i) as f64;
        num += (x - x_mean) * (y - y_mean);
        den += (x - x_mean) * (x - x_mean);
    }
    let slope = if den > 0.0 { num / den } else { 0.0 };
    let delta = ys[ys.len() - 1] - ys[0];
    eprintln!(
        "soak late growth (cycles 50-100): c50={:.1} MiB c100={:.1} MiB delta={delta:+.2} MiB endpoint={:.4} MiB/cycle slope={slope:+.4} MiB/cycle (gate <= {MAX_SLOPE_MIB_PER_CYCLE:.2} MiB/cycle)",
        ys[0],
        ys[ys.len() - 1],
        delta / 50.0
    );
    assert!(
        slope <= MAX_SLOPE_MIB_PER_CYCLE,
        "TsProgram drop soak failed late-growth check ({}): slope={slope:+.4} MiB/cycle > {MAX_SLOPE_MIB_PER_CYCLE:.2} MiB/cycle (c50={:.1} MiB c100={:.1} MiB delta={delta:+.2} MiB; cycle2={cycle2} KiB cycle20={cycle20} KiB ratio={ratio:.3}x)",
        path.file_name().and_then(|n| n.to_str()).unwrap_or(""),
        ys[0],
        ys[ys.len() - 1],
    );
}
