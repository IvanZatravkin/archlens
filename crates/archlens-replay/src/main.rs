mod bench;
mod context_projection;
mod replay;
mod report_cases;
mod review_cases;
mod small_cases;
mod synthetic;
mod yaml_files;

use std::fs;
use std::path::PathBuf;

use archlens_types::{Config, Snapshot};
use clap::{Parser, Subcommand};
use serde::Deserialize;

mod picture_cases;

#[derive(Parser)]
#[command(
    name = "archlens-replay",
    about = "Slice 1 native Rust parity and benchmark harness"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Run full Slice 1 replay on a neutrally-exported frozen capture, emitting 23 .rows files and stats.json.
    Replay {
        #[arg(long)]
        input: PathBuf,
        #[arg(long)]
        out: PathBuf,
        #[arg(long)]
        r#ref: String,
        #[arg(long)]
        fixtures: Option<PathBuf>,
        #[arg(long)]
        project: Option<String>,
    },
    /// Run streaming Rust crate-tree extractor on a neutrally-exported capture.
    RustGraph {
        #[arg(long)]
        input: PathBuf,
        #[arg(long)]
        out: Option<PathBuf>,
        #[arg(long)]
        facts_out: Option<PathBuf>,
        #[arg(long)]
        warm_second: bool,
    },
    /// Benchmark full cold single-side or two-sided facts extraction (TS + Rust).
    BenchFacts {
        #[arg(long)]
        input: PathBuf,
        #[arg(long)]
        two_sided: bool,
    },
    /// The Rust side of the review comparison (`scripts/rust-review-parity.cjs`).
    Review {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
    /// Read each listed YAML file, for `scripts/rust-yaml-parity.cjs`.
    YamlFiles {
        #[arg(long)]
        list: PathBuf,
    },
    /// Answer one recorded report case, for `scripts/rust-report-parity.cjs`.
    ReportCases {
        #[arg(long)]
        case: PathBuf,
        #[arg(long)]
        blobs: PathBuf,
        #[arg(long)]
        out: PathBuf,
    },
    /// Answer one recorded analysis call, for `scripts/rust-small-parity.cjs`.
    SmallCases {
        #[arg(long)]
        case: PathBuf,
        #[arg(long)]
        out: PathBuf,
    },
    /// Answer recorded TypeScript calls with the Rust functions of the pictures, summaries and diagram ports.
    PictureCases {
        #[arg(long)]
        cases: PathBuf,
        #[arg(long)]
        blobs: PathBuf,
        #[arg(long)]
        out: PathBuf,
        /// File that receives the peak resident memory in KiB.
        #[arg(long)]
        memory: PathBuf,
    },
}

#[derive(Deserialize)]
pub(crate) struct ExportedCapture {
    snapshot: Snapshot,
    #[serde(default)]
    config: Config,
}

pub(crate) fn read_vm_hwm_kib() -> u64 {
    fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|text| {
            text.lines()
                .find_map(|l| l.strip_prefix("VmHWM:"))
                .and_then(|v| v.split_whitespace().next())
                .and_then(|n| n.parse::<u64>().ok())
        })
        .unwrap_or(0)
}

pub(crate) fn read_vm_rss_kib() -> u64 {
    fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|text| {
            text.lines()
                .find_map(|l| l.strip_prefix("VmRSS:"))
                .and_then(|v| v.split_whitespace().next())
                .and_then(|n| n.parse::<u64>().ok())
        })
        .unwrap_or(0)
}

fn main() {
    let cli = Cli::parse();
    archlens_tsrs::with_ts_stack(move || match cli.command {
        Command::Replay {
            input,
            out,
            r#ref,
            fixtures,
            project,
        } => replay::run(&input, &out, &r#ref, fixtures.as_deref(), project),
        Command::RustGraph {
            input,
            out,
            facts_out,
            warm_second,
        } => bench::run_rust_graph(&input, out.as_deref(), facts_out.as_deref(), warm_second),
        Command::BenchFacts { input, two_sided } => bench::run_bench_facts(&input, two_sided),
        Command::Review { args } => {
            if let Err(error) = review_cases::run(&args) {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
        Command::YamlFiles { list } => {
            if let Err(error) = yaml_files::run(&list) {
                eprintln!("yaml-files: {error}");
                std::process::exit(1);
            }
        }
        Command::ReportCases { case, blobs, out } => {
            if let Err(error) = report_cases::run(&case, &blobs, &out) {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
        Command::SmallCases { case, out } => small_cases::run(&case, &out),
        Command::PictureCases {
            cases,
            blobs,
            out,
            memory,
        } => {
            let done = picture_cases::run(&cases, &blobs, &out).and_then(|()| {
                fs::write(&memory, read_vm_hwm_kib().to_string()).map_err(|e| e.to_string())
            });
            if let Err(message) = done {
                eprintln!("{message}");
                std::process::exit(1);
            }
        }
    });
}
