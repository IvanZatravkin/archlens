#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ -z "${CARGO_TARGET_DIR:-}" ]]; then
  echo "Set CARGO_TARGET_DIR to this worktree's own build folder." >&2
  exit 2
fi
if [[ "$(basename "$(realpath -m "$CARGO_TARGET_DIR")")" == ".cargo-target" ]]; then
  echo "CARGO_TARGET_DIR is the shared root: use a folder inside it, one per worktree." >&2
  exit 2
fi
export CARGO_TARGET_DIR
if [[ -z "${ARCHLENS_BENCH_INPUT:-}" ]]; then
  echo "Set ARCHLENS_BENCH_INPUT to a capture JSON file." >&2
  exit 2
fi
if [[ -z "${ARCHLENS_SLICE1_NOTES:-}" ]]; then
  echo "Set ARCHLENS_SLICE1_NOTES to the output directory for benchmark runs." >&2
  exit 2
fi
NOTES_DIR="$ARCHLENS_SLICE1_NOTES"
INPUT="$ARCHLENS_BENCH_INPUT"
OWN_DIR="$NOTES_DIR/runs/$(basename "$ROOT")"

RUST_ONLY=0
if [[ "${1:-}" == "--rust-only" ]]; then
  RUST_ONLY=1
fi

if [[ ! -f "$INPUT" ]]; then
  echo "Missing neutral capture $INPUT" >&2
  exit 1
fi

# Gate Rust-only timing on Rust graph output parity (per docs/rust-port.md)
if [[ "$RUST_ONLY" -eq 1 ]]; then
  "$ROOT/scripts/rust-parity-replay.sh" --rust-graph
fi

echo "=== Building archlens-replay (--release --offline) ==="
cargo build --release --offline -p archlens-replay --manifest-path "$ROOT/Cargo.toml"
# The build folder is shared with other branches: run this worktree's own copy.
mkdir -p "$OWN_DIR"
BIN="$OWN_DIR/archlens-replay"
cp "$CARGO_TARGET_DIR/release/archlens-replay" "$BIN"

python3 - "$BIN" "$INPUT" "$RUST_ONLY" "$OWN_DIR/bench-summary.json" <<'PY'
import json, statistics, subprocess, sys, time
from pathlib import Path

bin_path, inp, rust_only, out_json = sys.argv[1], sys.argv[2], sys.argv[3] == "1", Path(sys.argv[4])

def measure(args):
    t0 = time.monotonic()
    proc = subprocess.Popen([bin_path, *args], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    peak_hwm_kib = 0
    while proc.poll() is None:
        try:
            for line in Path(f"/proc/{proc.pid}/status").read_text().splitlines():
                if line.startswith("VmHWM:"):
                    val = int(line.split()[1])
                    if val > peak_hwm_kib:
                        peak_hwm_kib = val
                    break
        except OSError:
            pass
        time.sleep(0.05)
    stdout, stderr = proc.communicate()
    wall_ms = (time.monotonic() - t0) * 1000.0
    if proc.returncode != 0:
        raise RuntimeError(f"Command failed ({proc.returncode}): {stderr}")
    payload = json.loads(stdout.strip().splitlines()[-1])
    payload["polledWallMs"] = wall_ms
    payload["polledPeakRssKiB"] = max(peak_hwm_kib, payload.get("peakRssKiB", 0))
    return payload

results = {}
if rust_only:
    runs = [measure(["rust-graph", "--input", inp, "--warm-second"]) for _ in range(3)]
    med_cold = statistics.median(r["coldMs"] for r in runs)
    med_warm = statistics.median(r["warmMs"] for r in runs)
    med_rss = statistics.median(r["polledPeakRssKiB"] for r in runs) / 1024.0
    results["rust_only"] = {
        "runs": runs,
        "medianColdMs": med_cold,
        "medianWarmMs": med_warm,
        "medianPeakRssMiB": med_rss,
    }
    print(f"Rust graph (3x on {Path(inp).name}): median cold={med_cold:.1f}ms warm={med_warm:.1f}ms peakRSS={med_rss:.1f}MiB")
else:
    single = []
    two = []
    for _ in range(3):
        single.append(measure(["bench-facts", "--input", inp]))
        two.append(measure(["bench-facts", "--input", inp, "--two-sided"]))
    med_s = statistics.median(r["wallMs"] for r in single)
    med_s_rss = statistics.median(r["polledPeakRssKiB"] for r in single) / 1024.0
    med_t = statistics.median(r["wallMs"] for r in two)
    med_t_rss = statistics.median(r["polledPeakRssKiB"] for r in two) / 1024.0
    results["single_side"] = {"runs": single, "medianWallMs": med_s, "medianPeakRssMiB": med_s_rss}
    results["two_sided"] = {"runs": two, "medianWallMs": med_t, "medianPeakRssMiB": med_t_rss}
    print(f"Single-side cold facts (3x): median wall={med_s:.1f}ms peakRSS={med_s_rss:.1f}MiB")
    print(f"Two-sided   cold facts (3x): median wall={med_t:.1f}ms peakRSS={med_t_rss:.1f}MiB")

out_json.write_text(json.dumps(results, indent=2) + "\n")
print("Wrote", out_json)
PY
