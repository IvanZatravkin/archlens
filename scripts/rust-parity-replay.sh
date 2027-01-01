#!/usr/bin/env bash
set -euo pipefail

read -r -d '' VALIDATOR_PY <<'PY' || true
def validate_replay_manifest(m):
    if not isinstance(m, dict):
        raise SystemExit("FAIL: ARCHLENS_REPLAY_MANIFEST must be a JSON object")
    graph_ref = m.get("graphRef")
    if not isinstance(graph_ref, str) or not graph_ref.strip():
        raise SystemExit("FAIL: ARCHLENS_REPLAY_MANIFEST is missing non-empty graphRef")
    caps = m.get("captures")
    if not isinstance(caps, list) or len(caps) != 6:
        raise SystemExit(
            f"FAIL: ARCHLENS_REPLAY_MANIFEST must list exactly 6 captures, "
            f"got {len(caps) if isinstance(caps, list) else type(caps).__name__}"
        )
    seen_refs, seen_specs = set(), set()
    for i, c in enumerate(caps):
        if not isinstance(c, dict):
            raise SystemExit(f"FAIL: captures[{i}] must be an object")
        target, ref, spec = c.get("target"), c.get("ref"), c.get("spec")
        if not all(isinstance(v, str) and v.strip() for v in (target, ref, spec)):
            raise SystemExit(f"FAIL: captures[{i}] must have non-empty target, ref, and spec")
        if spec != f"{target}:{ref}":
            raise SystemExit(f"FAIL: captures[{i}] spec {spec!r} != {target}:{ref}")
        if ref in seen_refs or spec in seen_specs:
            raise SystemExit(f"FAIL: duplicate capture entry {spec!r}")
        seen_refs.add(ref)
        seen_specs.add(spec)
    pairs = m.get("pairs")
    if not isinstance(pairs, list) or len(pairs) != 4:
        raise SystemExit(
            f"FAIL: ARCHLENS_REPLAY_MANIFEST must list exactly 4 pairs, "
            f"got {len(pairs) if isinstance(pairs, list) else type(pairs).__name__}"
        )
    seen_labels, seen_pairs = set(), set()
    for i, p in enumerate(pairs):
        if not isinstance(p, dict):
            raise SystemExit(f"FAIL: pairs[{i}] must be an object")
        label, base, head = p.get("label"), p.get("base"), p.get("head")
        if not all(isinstance(v, str) and v.strip() for v in (label, base, head)):
            raise SystemExit(f"FAIL: pairs[{i}] must have non-empty label, base, and head")
        if base not in seen_refs or head not in seen_refs:
            raise SystemExit(f"FAIL: pairs[{i}] references unknown capture ref ({base!r}, {head!r})")
        if label in seen_labels or (base, head) in seen_pairs:
            raise SystemExit(f"FAIL: duplicate pair entry {label!r} ({base!r}, {head!r})")
        seen_labels.add(label)
        seen_pairs.add((base, head))
    return [(c["target"], c["ref"]) for c in caps]

def norm_invariants(st):
    val = st.get("invariants") if "invariants" in st else st.get("forge")
    if not isinstance(val, dict):
        return val
    return {
        "binding": val.get("binding"),
        "call": val.get("call"),
        "exportMemberOk": val.get("exportMemberOk") if "exportMemberOk" in val else val.get("buildStory"),
    }
PY

if [[ "${1:-}" == "--self-test" ]]; then
  ARCHLENS_VALIDATOR_PY="$VALIDATOR_PY" python3 - <<'PY'
import os

ns = {}
exec(os.environ["ARCHLENS_VALIDATOR_PY"], ns)
validate_replay_manifest = ns["validate_replay_manifest"]
norm_invariants = ns["norm_invariants"]

good = {
    "graphRef": "g1",
    "captures": [{"target": "t", "ref": f"r{i}", "spec": f"t:r{i}"} for i in range(6)],
    "pairs": [{"label": f"p{i}", "base": f"r{i}", "head": f"r{i+1}"} for i in range(4)],
}
assert len(validate_replay_manifest(good)) == 6
assert norm_invariants({"forge": {"binding": True, "call": {"line": 1}, "buildStory": True}}) == norm_invariants({"invariants": {"binding": True, "call": {"line": 1}, "exportMemberOk": True}})
assert norm_invariants({"forge": {"binding": True, "call": None, "buildStory": True}}) != norm_invariants({"invariants": None})

for name, bad, needle in [
    ("one capture", {**good, "captures": good["captures"][:1]}, "6 captures"),
    ("mismatched spec", {**good, "captures": [{**good["captures"][0], "spec": "t:wrong"}, *good["captures"][1:]]}, "spec"),
    ("duplicate capture", {**good, "captures": [good["captures"][0], good["captures"][0], *good["captures"][2:]]}, "duplicate capture"),
    ("missing pairs", {**good, "pairs": []}, "4 pairs"),
    ("duplicate pair", {**good, "pairs": [{**good["pairs"][0], "label": "p1"}, *good["pairs"][1:]]}, "duplicate pair"),
    ("duplicate pair label", {**good, "pairs": [{**good["pairs"][0], "label": "p1", "base": "r5", "head": "r0"}, *good["pairs"][1:]]}, "duplicate pair"),
    ("unknown pair ref", {**good, "pairs": [{"label": "p0", "base": "missing", "head": "r1"}, *good["pairs"][1:]]}, "unknown capture"),
    ("missing graphRef", {**good, "graphRef": ""}, "graphRef"),
]:
    try:
        validate_replay_manifest(bad)
    except SystemExit as exc:
        assert needle in str(exc), f"{name}: expected {needle!r} in {exc}"
    else:
        raise AssertionError(f"{name}: expected failure")
print("rust-parity-replay.sh --self-test: PASS")
PY
  exit 0
fi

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
if [[ -z "${ARCHLENS_SLICE1_NOTES:-}" ]]; then
  echo "Set ARCHLENS_SLICE1_NOTES to the replay notes directory." >&2
  exit 2
fi
if [[ -z "${ARCHLENS_REPLAY_MANIFEST:-}" ]]; then
  echo "Set ARCHLENS_REPLAY_MANIFEST to the JSON replay manifest outside Git." >&2
  exit 2
fi
NOTES_DIR="$ARCHLENS_SLICE1_NOTES"
INPUTS_DIR="$NOTES_DIR/inputs"
TS7_REF_DIR="$NOTES_DIR/ts7-ref-0.2.5"
MANIFEST="$ARCHLENS_REPLAY_MANIFEST"
# A checkout whose folder name says nothing (a lane copy) names its run folder itself.
OWN_DIR="$NOTES_DIR/runs/${ARCHLENS_REPLAY_RUN:-$(basename "$ROOT")}"
RUST_OUT_DIR="$OWN_DIR/rust-replay-out"

# `--captures a,b` replays and compares only those, without the unit tests: it finds differences but
# cannot pass the gate.
mapfile -t ALL_CAPTURES < <(ARCHLENS_VALIDATOR_PY="$VALIDATOR_PY" python3 -c '
import json, os, sys
ns = {}
exec(os.environ["ARCHLENS_VALIDATOR_PY"], ns)
m = json.load(open(sys.argv[1], encoding="utf-8"))
refs = ns["validate_replay_manifest"](m)
print("\n".join(f"{t}:{r}" for t, r in refs))
' "$MANIFEST")
GRAPH_REF="$(ARCHLENS_VALIDATOR_PY="$VALIDATOR_PY" python3 -c '
import json, os, sys
ns = {}
exec(os.environ["ARCHLENS_VALIDATOR_PY"], ns)
m = json.load(open(sys.argv[1], encoding="utf-8"))
ns["validate_replay_manifest"](m)
print(m["graphRef"])
' "$MANIFEST")"
SPECS=("${ALL_CAPTURES[@]}")
MODE="full"
if [[ "${1:-}" == "--rust-graph" ]]; then
  MODE="rust-graph"
elif [[ "${1:-}" == "--captures" ]]; then
  SPECS=()
  IFS=, read -ra CHOSEN <<<"${2:?--captures needs names, comma-separated}"
  for name in "${CHOSEN[@]}"; do
    found=""
    for spec in "${ALL_CAPTURES[@]}"; do
      [[ "${spec#*:}" == "$name" ]] && found=$spec
    done
    [[ -n "$found" ]] || { echo "Unknown capture: $name" >&2; exit 2; }
    SPECS+=("$found")
  done
elif [[ -n "${1:-}" ]]; then
  echo "Unknown argument: $1" >&2
  exit 2
fi

# Each of our crates in the build log must have been compiled, from this checkout.
check_build_log() { # <build log> <crate>...
  local log=$1 crate
  shift
  if grep -E '^ *Compiling archlens-' "$log" | grep -vF "($ROOT/"; then
    echo "Build compiled a crate of ours from outside $ROOT: the replay does not count." >&2
    return 1
  fi
  for crate in "$@"; do
    if ! grep -E "^ *Compiling $crate v" "$log" | grep -qF "($ROOT/crates/$crate)"; then
      echo "Build did not compile $crate from $ROOT: the replay does not count." >&2
      return 1
    fi
  done
}

# one replay per build folder; the lock goes with the process
mkdir -p "$CARGO_TARGET_DIR" "$OWN_DIR"
exec 9>"$CARGO_TARGET_DIR/replay.lock"
if ! flock -n 9; then
  echo "Another replay is using $CARGO_TARGET_DIR." >&2
  exit 2
fi

echo "=== Replay of commit $(git -C "$ROOT" rev-parse HEAD) in $ROOT"
if [[ -n "$(git -C "$ROOT" status --porcelain)" ]]; then
  echo "Uncommitted changes: yes"
else
  echo "Uncommitted changes: no"
fi

export CARGO_TERM_COLOR=never
MEMBERS=$(cargo metadata --no-deps --offline --format-version 1 --manifest-path "$ROOT/Cargo.toml" |
  python3 -c 'import json, sys; print(" ".join(p["name"] for p in json.load(sys.stdin)["packages"]))')
CLEAN=()
for crate in $MEMBERS; do CLEAN+=(-p "$crate"); done
cargo clean "${CLEAN[@]}" --manifest-path "$ROOT/Cargo.toml"
cargo clean --release "${CLEAN[@]}" --manifest-path "$ROOT/Cargo.toml"

echo "=== Building archlens-replay (--release --offline) ==="
BUILT=$(cargo tree --offline -p archlens-replay -e normal,build --prefix none --manifest-path "$ROOT/Cargo.toml" |
  awk '/^archlens-/ { print $1 }' | sort -u)
cargo build --release --offline -p archlens-replay --manifest-path "$ROOT/Cargo.toml" 2>&1 | tee "$OWN_DIR/build.log"
check_build_log "$OWN_DIR/build.log" $BUILT
# Run a copy of its own: the folder's next build replaces the binary.
BIN="$OWN_DIR/archlens-replay"
cp "$CARGO_TARGET_DIR/release/archlens-replay" "$BIN"

if [[ "$MODE" == "rust-graph" ]]; then
  echo "=== Rust crate-tree output parity on $GRAPH_REF ==="
  mkdir -p "$RUST_OUT_DIR"
  RUST_JSON="$RUST_OUT_DIR/rust-graph-$GRAPH_REF.json"
  RUST_FACTS="$RUST_OUT_DIR/rust-graph-$GRAPH_REF.facts.txt"
  "$BIN" rust-graph --input "$INPUTS_DIR/$GRAPH_REF.json" --out "$RUST_JSON" --facts-out "$RUST_FACTS" --warm-second

  python3 -u - "$TS7_REF_DIR/rust-graph-$GRAPH_REF.json" "$RUST_JSON" "$RUST_FACTS" <<'PY'
import json, sys
from collections import Counter

ref_path, cand_path, cand_facts_path = sys.argv[1], sys.argv[2], sys.argv[3]
ref = json.load(open(ref_path))
cand = json.load(open(cand_path))

def counts(d):
    return {k: len(d[k]) for k in ["workspaces", "crates", "dependencies", "modules", "uses", "limits"]}

rc, cc = counts(ref), counts(cand)
print("0.2.5 reference counts:", rc)
print("Rust streaming  counts:", cc)

substantive = []

for k in ["workspaces", "crates", "dependencies", "modules", "uses"]:
    if rc[k] != cc[k]:
        substantive.append(f"count mismatch on {k}: ref={rc[k]} rust={cc[k]}")

if ref["workspaces"] != cand["workspaces"]:
    substantive.append("workspaces differ")
if ref["crates"] != cand["crates"]:
    substantive.append("crates differ")
if ref["dependencies"] != cand["dependencies"]:
    substantive.append("dependencies differ")

def first_difference(ref_rows, cand_rows):
    pairs = list(zip(ref_rows, cand_rows))
    at = next(i for i, (a, b) in enumerate(pairs) if a != b)
    moved = sum(a != b for a, b in pairs)
    return f"{moved} of {len(pairs)} positions differ, first at {at}: ref={pairs[at][0]!r} rust={pairs[at][1]!r}"

# Exact module equality (no helper_process_test exemption).
ref_mods = Counter(json.dumps(m, sort_keys=True) for m in ref["modules"])
cand_mods = Counter(json.dumps(m, sort_keys=True) for m in cand["modules"])
if ref_mods != cand_mods:
    missing = sum((ref_mods - cand_mods).values())
    extra = sum((cand_mods - ref_mods).values())
    substantive.append(f"modules differ: missing={missing} extra={extra}")
elif ref["modules"] != cand["modules"]:
    substantive.append("modules order differs: " + first_difference(ref["modules"], cand["modules"]))

# Exact use equality, order included (no helper_process_test exemption).
ref_uses = Counter(json.dumps(u, sort_keys=True) for u in ref["uses"])
cand_uses = Counter(json.dumps(u, sort_keys=True) for u in cand["uses"])
if ref_uses != cand_uses:
    missing = list((ref_uses - cand_uses).items())[:5]
    extra = list((cand_uses - ref_uses).items())[:5]
    substantive.append(f"uses differ: missing_total={sum((ref_uses-cand_uses).values())} extra_total={sum((cand_uses-ref_uses).values())} sample_miss={missing[:1]} sample_extra={extra[:1]}")
elif ref["uses"] != cand["uses"]:
    substantive.append("uses order differs: " + first_difference(ref["uses"], cand["uses"]))

# Exact limit comparison, order included.
def lim_key(l):
    return (l.get("kind"), l.get("file"), l.get("line"), l.get("detail"))

ref_lims = Counter(lim_key(l) for l in ref["limits"])
cand_lims = Counter(lim_key(l) for l in cand["limits"])
for key, cnt in sorted((cand_lims - ref_lims).items(), key=repr):
    substantive.append(f"unexpected extra limit ({cnt}x): {key}")
for key, cnt in sorted((ref_lims - cand_lims).items(), key=repr):
    substantive.append(f"unexpected missing limit ({cnt}x): {key}")
ref_order, cand_order = ([lim_key(l) for l in d["limits"]] for d in (ref, cand))
if ref_lims == cand_lims and ref_order != cand_order:
    substantive.append("limits order differs: " + first_difference(ref_order, cand_order))

# Compare canonical facts.txt generated from reference JSON against Rust facts.txt output.
# Format mirrors crates/archlens-replay/src/main.rs:run_rust_graph.
def render_facts(d):
    out = [
        f"rust-crate-tree workspaces={len(d['workspaces'])} crates={len(d['crates'])} "
        f"dependencies={len(d['dependencies'])} modules={len(d['modules'])} "
        f"uses={len(d['uses'])} limits={len(d['limits'])}"
    ]
    for c in d["crates"]:
        out.append(f"crate {c['id']} {c['name']} {c['manifest']}")
    for dep in d["dependencies"]:
        out.append(f"dep {dep['from']} -> {dep['to']} ({dep['dependencyKind']})")
    for l in d["limits"]:
        line_val = "None" if l.get("line") is None else f"Some({l['line']})"
        out.append(f"limit {l['kind']} {line_val} {l['file']} {l['detail']}")
    return "\n".join(out) + "\n"

ref_facts_text = render_facts(ref)
cand_facts_text = open(cand_facts_path).read()
ref_lines = ref_facts_text.splitlines()
cand_lines = cand_facts_text.splitlines()
ref_header, ref_body = ref_lines[0], Counter(ref_lines[1:])
cand_header, cand_body = cand_lines[0], Counter(cand_lines[1:])
expected_header = (
    f"rust-crate-tree workspaces={rc['workspaces']} crates={rc['crates']} "
    f"dependencies={rc['dependencies']} modules={rc['modules']} "
    f"uses={rc['uses']} limits={rc['limits']}"
)
if cand_header != expected_header:
    substantive.append(f"facts.txt header mismatch: got={cand_header!r} expected={expected_header!r}")
unexpected_extra_facts = cand_body - ref_body
unexpected_missing_facts = ref_body - cand_body
if unexpected_extra_facts:
    substantive.append(f"facts.txt unexpected extra lines ({sum(unexpected_extra_facts.values())}): {list(unexpected_extra_facts.items())[:3]}")
if unexpected_missing_facts:
    substantive.append(f"facts.txt unexpected missing lines ({sum(unexpected_missing_facts.values())}): {list(unexpected_missing_facts.items())[:3]}")
if ref_body == cand_body and ref_lines[1:] != cand_lines[1:]:
    substantive.append("facts.txt line order differs: " + first_difference(ref_lines[1:], cand_lines[1:]))

print(f"Rust graph parity (incl. facts.txt): substantive={len(substantive)}")
for s in substantive:
    print("  [SUBSTANTIVE]", s)

if substantive:
    raise SystemExit(f"FAIL: {len(substantive)} substantive Rust crate-tree differences")
print("PASS: Rust crate-tree JSON and facts.txt parity verified.")
PY
  exit 0
fi

if [[ ${#SPECS[@]} == "${#ALL_CAPTURES[@]}" ]]; then
  echo "=== Running workspace unit tests (positive coverage for all 12 queries + assignability + default vs --project) ==="
  cargo test --workspace --offline --manifest-path "$ROOT/Cargo.toml" 2>&1 | tee "$OWN_DIR/test.log"
  check_build_log "$OWN_DIR/test.log" $MEMBERS
fi

echo "=== Running native Rust replay: ${SPECS[*]} ==="
mkdir -p "$RUST_OUT_DIR"
for spec in "${SPECS[@]}"; do
  ref=${spec#*:}
  FIXTURE_PATH="$(python3 -c 'import json,sys; m=json.load(open(sys.argv[1])); print(next((c.get("fixtures","") for c in m["captures"] if c["ref"]==sys.argv[2]), ""))' "$MANIFEST" "$ref")"
  FIX_ARGS=()
  if [[ -n "$FIXTURE_PATH" ]]; then
    FIX_ARGS=(--fixtures "$FIXTURE_PATH")
  fi
  "$BIN" replay --input "$INPUTS_DIR/$ref.json" --out "$RUST_OUT_DIR" --ref "$ref" "${FIX_ARGS[@]}"
done

echo "=== Comparing .rows files + stable stats + equivalent digest inputs + changed-export pairs ==="
ARCHLENS_VALIDATOR_PY="$VALIDATOR_PY" python3 -u - "$TS7_REF_DIR" "$RUST_OUT_DIR" "$ROOT/crates/archlens-tsrs/src/ts7_libs.rs" "$OWN_DIR/parity-summary.json" "$MANIFEST" "${SPECS[@]#*:}" <<'PY'
import hashlib, json, os, re, subprocess, sys
from collections import Counter, defaultdict
from pathlib import Path

_ns = {}
exec(os.environ["ARCHLENS_VALIDATOR_PY"], _ns)
validate_replay_manifest = _ns["validate_replay_manifest"]
norm_invariants = _ns["norm_invariants"]

ref_dir, cand_dir, libs_source, out_json, manifest_path = (
    Path(sys.argv[1]),
    Path(sys.argv[2]),
    Path(sys.argv[3]),
    Path(sys.argv[4]),
    Path(sys.argv[5]),
)
MANIFEST = json.load(open(manifest_path, encoding="utf-8"))
# Library name -> embedded file, from the table that embeds them: the files' own names may differ.
_libs_table = libs_source.read_text(encoding="utf-8")
LIB_FILES = {
    name: libs_source.parent / path
    for name, path in re.findall(r'\(\s*"([^"]+)",\s*include_str!\(\s*"([^"]+)"\s*\),?\s*\)', _libs_table)
}
if not LIB_FILES or len(LIB_FILES) != _libs_table.count("include_str!(") or not all(
    p.is_file() for p in LIB_FILES.values()
):
    raise SystemExit(f"FAIL: cannot read the embedded library table in {libs_source}")

all_refs = validate_replay_manifest(MANIFEST)
chosen = set(sys.argv[6:])
if not chosen:
    raise SystemExit("FAIL: no captures selected for comparison")
unknown = sorted(chosen - {ref for _, ref in all_refs})
if unknown:
    raise SystemExit(f"FAIL: unknown captures selected: {unknown}")
partial = len(chosen) < len(all_refs)
refs = [(target, ref) for target, ref in all_refs if ref in chosen]

TEXT_SLIGHT_FILES = {"signature.rows", "export-signature.rows", "type.rows", "arity.rows"}
INDEXED_PAYLOAD_FILES = {
    "execution.rows",
    "decision.rows",
    "raw-extension.rows",
    "normalized-extension.rows",
    "link.rows",
    "extension-limit.rows",
}
MULTISET_FILES = {"limit.rows", "unknown.rows", "diagnostic.rows", "dynamic.rows"}

# Named contested JS inference exceptions loaded from the external replay manifest.
CONTESTED_CAPTURES = tuple(MANIFEST.get("contestedCaptures", ()))
CONTESTED_FIELDS = {
    (item["file"], item["name"]): item["field"] for item in MANIFEST.get("contestedFields", [])
}

def contested_field(ref_name, name, key):
    """The extra field a row of this kind and key may have, or None."""
    if ref_name not in CONTESTED_CAPTURES or name == "type.rows":
        return None
    # arity.rows keys a row by ["signature", key] or ["export-signature", key] of the row it came from.
    if name == "arity.rows":
        key = key[1]
    symbol = (key["file"], key["name"]) if isinstance(key, dict) else tuple(key)
    return CONTESTED_FIELDS.get(symbol)

def only_extra_field(field, today, rust):
    """The Rust text is today's with exactly the one field added."""
    if not (isinstance(today, str) and isinstance(rust, str)):
        return False
    extra = re.compile(rf"\b{field}\?: ?any;? ?")
    return (not extra.search(today) and len(extra.findall(rust)) == 1
            and _norm_sig(today) == _norm_sig(extra.sub("", rust)))

def _norm_sig(s):
    if not isinstance(s, str):
        return s
    s = re.sub(r"\s+", " ", s).strip()
    s = re.sub(r"[,;]?\s*([}\])])", r"\1", s)
    return s

# The text rows: [text, status, arity] (signature), [text, status] (export signature), [text, arity]
# (arity) and the text itself (type). Everything but the text must be equal for two rows to be paired.
def _row_text(name, value):
    return value if name == "type.rows" else value[0]

def _same_shape(name, a, b):
    if name == "type.rows":
        return (a is None) == (b is None)
    return (isinstance(a, list) and isinstance(b, list) and len(a) == len(b)
            and a[1:] == b[1:] and (a[0] is None) == (b[0] is None))

TEXT_ROWS = ("signature.rows", "export-signature.rows", "arity.rows", "type.rows")
# (today's text, the Rust text) -> what scripts/rust-signature-check.cjs says about the pair.
TEXT_VERDICTS = {}

# Open work before the cutover, accepted by name and counted, not slight: on the configured captures the
# Rust checker writes this one type out, in some places of a text, where TypeScript prints its name. A row
# passes only if both texts, with the name put back wherever the declaration's own structure stands, are
# the same signature, and Rust writes it out in every place where TypeScript does.
WRITTEN_OUT_NAME = MANIFEST.get("writtenOutName", "")
WRITTEN_OUT_CAPTURES = tuple(MANIFEST.get("writtenOutCaptures", ()))
# (kind of row, today's text, Rust text) -> both texts with the name put back, for the capture being compared.
NAMED_AGAIN = {}

def written_out_pattern(ref_root):
    """Matches the named type, or its structure as the reference's own declaration row has it, its members
    imported from one module or, as in the declaration, from none; layout and a `;` before the closing
    brace aside."""
    for key, value in load_rows(ref_root / "signature.rows"):
        if key["name"] == WRITTEN_OUT_NAME and key["kind"] == "type":
            found = re.fullmatch(rf"export type {WRITTEN_OUT_NAME} = (.*);", value[0], re.S)
            break
    else:
        return None
    if not found:
        return None
    module = r'import\("[^"]*"\)\.'
    tokens = re.findall(r'"[^"]*"|\w+|\S', found[1])
    pattern, previous, imported = "", "", False
    for i, token in enumerate(tokens):
        if token == ";" and tokens[i + 1:i + 2] == ["}"]:
            continue
        if pattern:
            pattern += r"\s+" if re.match(r"\w", token) and re.match(r"\w", previous[-1]) else r"\s*"
        if token == "Entity":
            pattern += ("(?P=member)" if imported else f"(?P<member>(?:{module})?)") + "Entity"
            imported = True
        else:
            pattern += (r";?\s*" if token == "}" else "") + re.escape(token)
        previous = token
    return re.compile(rf"(?P<structure>{pattern})|(?P<named>(?:{module})?)\b{WRITTEN_OUT_NAME}\b")

def name_again(text, pattern, unqualified=()):
    """`text` with each written-out copy replaced by the name, and for each place whether it was written out
    and from which module. The places in `unqualified` get the name without its module."""
    places = []
    def put_back(found):
        written = found["structure"] is not None
        module = found["member" if written else "named"]
        places.append((written, module))
        return ("" if len(places) - 1 in unqualified else module) + WRITTEN_OUT_NAME
    return pattern.sub(put_back, text), places

def named_pair(today, rust, pattern):
    rust, theirs = name_again(rust, pattern)
    # A copy written as the declaration has it names no module, so today's name there is compared without one.
    bare = {i for i, (written, module) in enumerate(theirs) if written and not module}
    today, ours = name_again(today, pattern, bare)
    ours, theirs = [written for written, _ in ours], [written for written, _ in theirs]
    if len(ours) != len(theirs) or ours == theirs or any(a and not b for a, b in zip(ours, theirs)):
        return None
    return today, rust

def compare_texts(ref, ref_root, cand_root):
    """One node call for every pair of texts of a capture that the four text kinds could pair."""
    pairs = set()
    NAMED_AGAIN.clear()
    pattern = written_out_pattern(ref_root) if ref in WRITTEN_OUT_CAPTURES else None
    for name in TEXT_ROWS:
        sides = []
        for root in (ref_root, cand_root):
            rows = defaultdict(list)
            for k, v in load_rows(root / name):
                rows[json.dumps(k, sort_keys=True)].append(v)
            sides.append(rows)
        today, cand = sides
        for k in today.keys() & cand.keys():
            rem_r, rem_c = pair_values_multiset(today[k], cand[k])
            for a in rem_r if pattern else ():
                for b in rem_c:
                    text, other = _row_text(name, a), _row_text(name, b)
                    if not (_same_shape(name, a, b) and isinstance(text, str) and isinstance(other, str)
                            and WRITTEN_OUT_NAME in text):
                        continue
                    named = named_pair(text, other, pattern)
                    if named:
                        NAMED_AGAIN[name, text, other] = named
                        pairs.add(named)
            pairs.update((_row_text(name, a), _row_text(name, b)) for a in rem_r for b in rem_c
                         if _same_shape(name, a, b) and isinstance(_row_text(name, a), str)
                         and isinstance(_row_text(name, b), str))
    pairs = sorted(pairs)
    script = ("const {compareSignatures} = require(process.argv[1]);"
              "const pairs = JSON.parse(require('fs').readFileSync(0, 'utf8'));"
              "process.stdout.write(JSON.stringify(pairs.map(([a, b]) => compareSignatures(a, b))));")
    check = Path(sys.argv[3]).resolve().parents[3] / "scripts" / "rust-signature-check.cjs"
    answer = subprocess.run(["node", "-e", script, str(check)], input=json.dumps(pairs),
                            capture_output=True, text=True, check=True, timeout=600)
    TEXT_VERDICTS.update(zip(pairs, json.loads(answer.stdout)))

def text_verdict(name, a, b):
    """The check's answer for two rows of the same shape; rows without text have nothing left to differ in."""
    return TEXT_VERDICTS.get((_row_text(name, a), _row_text(name, b)), {"difference": "no text to compare"})

def _from_difference(a, b):
    """Both texts from their first difference on, layout aside."""
    a, b = (str(_norm_sig(x)) for x in (a, b))
    at = next((i for i, (x, y) in enumerate(zip(a, b)) if x != y), min(len(a), len(b)))
    return {"at": at, "ref_from": a[at:at + 120], "rust_from": b[at:at + 120]}

def is_lib_path(p):
    return isinstance(p, str) and (
        p.startswith("/__arch_engine_ts7__/lib/")
        or p.startswith("bundled:///")
        or p.startswith("typescript/lib/")
        or p.startswith("lib:")
    )

def lib_basename(p):
    if not is_lib_path(p):
        return None
    if p.startswith("lib:"):
        return p[4:]
    return p.rsplit("/", 1)[-1]

# UTF-16 offset -> enclosing declaration identity from embedded TS7.1.2 lib.*.d.ts files.
_LIB_CACHE = {}
DECL_HEADER_RE = re.compile(
    r"^\s*(?:export\s+)?(?:declare\s+)?(?:interface|class|type|namespace|module|enum|function|var|const|let)\s+([A-Za-z0-9_$]+)"
)

def _load_lib_index(fname):
    if fname in _LIB_CACHE:
        return _LIB_CACHE[fname]
    p = LIB_FILES.get(fname)
    if p is None:
        _LIB_CACHE[fname] = None
        return None
    text = p.read_text(encoding="utf-8")
    # Build UTF-16 cumulative offsets per line.
    lines = text.split("\n")
    starts = []
    pos = 0
    for line in lines:
        starts.append(pos)
        pos += len(line.encode("utf-16-le")) // 2 + 1  # +1 for '\n'
    _LIB_CACHE[fname] = (lines, starts)
    return _LIB_CACHE[fname]

def lib_decl_identity(path, start_u16, end_u16):
    fname = lib_basename(path)
    if fname is None or not isinstance(start_u16, int):
        return None
    idx = _load_lib_index(fname)
    if idx is None:
        return None
    lines, starts = idx
    import bisect
    li = bisect.bisect_right(starts, start_u16) - 1
    if li < 0 or li >= len(lines):
        return None
    line_text = lines[li].strip()
    enclosing = None
    for j in range(li, -1, -1):
        m = DECL_HEADER_RE.match(lines[j])
        if m:
            enclosing = m.group(0).strip()
            break
    return (fname, enclosing, line_text)

def same_lib_declaration(rf, rs, re_, cf, cs, ce):
    rbase, cbase = lib_basename(rf), lib_basename(cf)
    if not rbase or not cbase or rbase != cbase:
        return False
    if rs == cs and re_ == ce:
        return True
    rid = lib_decl_identity(rf, rs, re_)
    cid = lib_decl_identity(cf, cs, ce)
    return rid is not None and rid == cid

def same_lib_location_dict(rd, cd):
    if not isinstance(rd, dict) or not isinstance(cd, dict):
        return False
    rf, cf = rd.get("file"), cd.get("file")
    if not (is_lib_path(rf) and is_lib_path(cf)):
        return False
    if not same_lib_declaration(rf, rd.get("start"), rd.get("end"), cf, cd.get("start"), cd.get("end")):
        return False
    rk = {k: v for k, v in rd.items() if k not in ("file", "start", "end", "line", "column", "endLine", "endColumn")}
    ck = {k: v for k, v in cd.items() if k not in ("file", "start", "end", "line", "column", "endLine", "endColumn")}
    return rk == ck

def same_unknown_value_with_lib_identity(rv, cv):
    if rv == cv:
        return True
    if type(rv) is not type(cv):
        return False
    if isinstance(rv, dict):
        if set(rv.keys()) != set(cv.keys()):
            return False
        for k in rv:
            rval, cval = rv[k], cv[k]
            if rval == cval:
                continue
            if k == "selectedSignature" and same_lib_location_dict(rval, cval):
                continue
            if k == "candidates" and isinstance(rval, list) and isinstance(cval, list) and len(rval) == len(cval):
                if all(a == b or same_lib_location_dict(a, b) for a, b in zip(rval, cval)):
                    continue
            return False
        return True
    return False

def load_rows(path):
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]

def canonical_digest_of_rows_dir(root):
    h = hashlib.sha256()
    for p in sorted(root.glob("*.rows")):
        h.update(p.name.encode("utf-8"))
        h.update(b"\0")
        rows = sorted(json.dumps(r, sort_keys=True) for r in load_rows(p))
        for r in rows:
            h.update(r.encode("utf-8"))
            h.update(b"\n")
    return h.hexdigest()

def is_report_sig_whitespace_only(key, rv, cv):
    if key == "types" and isinstance(rv, list) and isinstance(cv, list) and len(rv) == len(cv):
        for a, b in zip(rv, cv):
            if a == b:
                continue
            if not (isinstance(a, dict) and isinstance(b, dict) and set(a.keys()) == set(b.keys())):
                return False
            for fk in a:
                if a[fk] == b[fk]:
                    continue
                if fk == "definition" and _norm_sig(a[fk]) == _norm_sig(b[fk]):
                    continue
                if fk == "proofDetail" and isinstance(a[fk], str) and isinstance(b[fk], str):
                    ra, rb = a[fk].split(" (", 1), b[fk].split(" (", 1)
                    if len(ra) == 2 and len(rb) == 2 and ra[0] == rb[0] and _norm_sig(ra[1]) == _norm_sig(rb[1]):
                        continue
                return False
        return True
    if key == "findings" and isinstance(rv, list) and isinstance(cv, list) and len(rv) == len(cv):
        for a, b in zip(rv, cv):
            if a == b:
                continue
            if not (isinstance(a, dict) and isinstance(b, dict) and set(a.keys()) == set(b.keys())):
                return False
            for fk in a:
                if a[fk] == b[fk]:
                    continue
                if fk == "message" and isinstance(a[fk], str) and isinstance(b[fk], str):
                    # Allow whitespace-only formatting diff inside embedded parenthesised signature text.
                    ra, rb = a[fk].split(" (", 1), b[fk].split(" (", 1)
                    if len(ra) == 2 and len(rb) == 2 and ra[0] == rb[0] and _norm_sig(ra[1]) == _norm_sig(rb[1]):
                        continue
                return False
        return True
    return False

def pair_values_multiset(rvs, cvs):
    rc = Counter(json.dumps(v, sort_keys=True) for v in rvs)
    cc = Counter(json.dumps(v, sort_keys=True) for v in cvs)
    common = rc & cc
    rem_r = [json.loads(s) for s in (rc - common).elements()]
    rem_c = [json.loads(s) for s in (cc - common).elements()]
    return rem_r, rem_c

def is_legacy_lib_identity_only(rv, cv):
    if not isinstance(rv, dict) or not isinstance(cv, dict):
        return False
    rf, cf = rv.get("filePath"), cv.get("filePath")
    if not (is_lib_path(rf) and is_lib_path(cf)):
        return False
    if not same_lib_declaration(rf, rv.get("start"), rv.get("end"), cf, cv.get("start"), cv.get("end")):
        return False
    return (
        rv.get("name") == cv.get("name")
        and rv.get("kind") == cv.get("kind")
        and rv.get("qualifiedName") == cv.get("qualifiedName")
    )

def order_differences(ref_rows, cand_rows):
    """Rows that stand in another place: no order or position number is slight."""
    def canon(value):
        return json.dumps(value, sort_keys=True)
    found = []
    ref_keys, cand_keys = [canon(k) for k, _ in ref_rows], [canon(k) for k, _ in cand_rows]
    if ref_keys != cand_keys and Counter(ref_keys) == Counter(cand_keys):
        at = [i for i, (a, b) in enumerate(zip(ref_keys, cand_keys)) if a != b]
        examples = [{"row": i, "ref": canon(ref_rows[i])[:700], "rust": canon(cand_rows[i])[:700]} for i in at[:3]]
        found.append({"kind": "key-order", "rows": len(at), "examples": examples})
    values = [defaultdict(list), defaultdict(list)]
    for side, rows in zip(values, (ref_rows, cand_rows)):
        for k, v in rows:
            side[canon(k)].append(canon(v))
    moved, examples = 0, []
    for k, ref_values in values[0].items():
        cand_values = values[1].get(k, [])
        if ref_values != cand_values and Counter(ref_values) == Counter(cand_values):
            apart = [(a, b) for a, b in zip(ref_values, cand_values) if a != b]
            moved += len(apart)
            examples += [{"key": k[:220], "ref": a[:700], "rust": b[:700]} for a, b in apart[: 3 - len(examples)]]
    if moved:
        found.append({"kind": "order-within-key", "rows": moved, "examples": examples})
    return found

# Extension links are compared source by source. NOT CHECKED: the order of the sources themselves. The
# reference lists a source where it first appears among all the graph's relations, and the replay has
# only the `contains` relations to rank them by. Position numbers, which follow that order, go with it.
def links_by_source(ref_rows, cand_rows):
    """Both sides' links with their sources in the reference's order, and how many sources differ in place."""
    sides = []
    for rows in (ref_rows, cand_rows):
        groups = {}
        for k, v in rows:
            source = k[1] if isinstance(k, list) else k
            groups.setdefault(source, []).append([k, v[1] if isinstance(v, list) else v])
        sides.append(groups)
    ref, cand = sides
    moved = sum(a != b for a, b in zip(ref, cand)) + abs(len(ref) - len(cand))
    order = list(ref) + [source for source in cand if source not in ref]
    return *([row for source in order for row in side.get(source, [])] for side in sides), moved

# Object keys in another order are a class of their own: counted and shown, not failed. The two sides
# agree on the content of these rows; only the text they would be written as differs. The exception is a
# map keyed by names taken from the analysed source, the `fields` of an expression of kind "object": its
# order is data, so there a difference fails.
def name_map_reordered(a, b):
    if isinstance(a, dict):
        names = a.get("fields") if a.get("kind") == "object" else None
        if isinstance(names, dict) and list(names) != list(b["fields"]):
            return True
        return any(name_map_reordered(v, b[k]) for k, v in a.items())
    return isinstance(a, list) and any(name_map_reordered(x, y) for x, y in zip(a, b))

def first_key_order_difference(a, b, path="$"):
    if isinstance(a, dict):
        for at, (x, y) in enumerate(zip(a, b)):
            if x != y:
                return {"path": path, "key": at, "ref": x, "rust": y}
        children = ((f"{path}.{k}", a[k], b[k]) for k in a)
    elif isinstance(a, list):
        children = ((f"{path}[{i}]", x, y) for i, (x, y) in enumerate(zip(a, b)))
    else:
        return None
    for child, x, y in children:
        found = first_key_order_difference(x, y, child)
        if found:
            return found
    return None

def key_order_rows(name, ref_rows, cand_rows):
    """Rows equal in content to a row of the other side, position number aside, with keys ordered differently."""
    def content(row):
        k, v = row
        if name in INDEXED_PAYLOAD_FILES and isinstance(v, list) and len(v) >= 2 and isinstance(v[0], int):
            v = v[1:]
        return [k, v]
    others = defaultdict(list)
    for row in cand_rows:
        row = content(row)
        others[json.dumps(row, sort_keys=True)].append(row)
    count, first, failing = 0, None, []
    for row in ref_rows:
        row = content(row)
        match = others.get(json.dumps(row, sort_keys=True))
        if match:
            other = match.pop()
            if name_map_reordered(row, other):
                failing.append({"kind": "name-map-order", "key": row[0], "ref": row[1], "cand": other[1]})
            found = first_key_order_difference(row, other)
            if found:
                count += 1
                first = first or found
    return count, first, failing

def classify_file(ref_name, name, ref_rows, cand_rows):
    slight, substantive, samples_slight, samples_sub = classify_values(ref_name, name, ref_rows, cand_rows)
    for difference in order_differences(ref_rows, cand_rows):
        substantive += difference["rows"]
        samples_sub.insert(0, difference)
    return slight, substantive, samples_slight, samples_sub

def classify_values(ref_name, name, ref_rows, cand_rows):
    """What differs between the values under each key; order is judged by `order_differences`."""
    slight = 0
    substantive = 0
    samples_slight = []
    samples_sub = []

    if name in TEXT_SLIGHT_FILES:
        rmap = defaultdict(list)
        cmap = defaultdict(list)
        for k, v in ref_rows:
            rmap[json.dumps(k, sort_keys=True)].append(v)
        for k, v in cand_rows:
            cmap[json.dumps(k, sort_keys=True)].append(v)
        for k in set(rmap) - set(cmap):
            substantive += len(rmap[k])
            if len(samples_sub) < 3:
                samples_sub.append({"kind": "missing-key", "key": k, "count": len(rmap[k])})
        for k in set(cmap) - set(rmap):
            substantive += len(cmap[k])
            if len(samples_sub) < 3:
                samples_sub.append({"kind": "extra-key", "key": k, "count": len(cmap[k])})
        for k in sorted(set(rmap) & set(cmap)):
            rem_r, rem_c = pair_values_multiset(rmap[k], cmap[k])
            if not rem_r and not rem_c:
                continue
            if len(rem_r) != len(rem_c):
                substantive += abs(len(rem_r) - len(rem_c))
                if len(samples_sub) < 3:
                    samples_sub.append({"kind": "multiplicity-diff", "key": k, "ref": len(rmap[k]), "rust": len(cmap[k])})
            # Pair the rest: equal status, arity and presence first, then the best text agreement.
            left_r, unmatched_c = list(rem_r), list(rem_c)
            field = contested_field(ref_name, name, json.loads(k))
            for rv in list(left_r) if field else ():
                match = next((i for i, cv in enumerate(unmatched_c) if _same_shape(name, rv, cv)
                              and only_extra_field(field, _row_text(name, rv), _row_text(name, cv))), None)
                if match is None:
                    continue
                left_r.remove(rv)
                cv = unmatched_c.pop(match)
                slight += 1
                contested_counts[f"{ref_name} {name} {field}"] += 1
                text_classes[(ref_name, name, "named exception")] += 1
                samples_slight.append({"key": k, "ref": rv, "rust": cv, "contested": f"{field}?: any"})
            for rv in list(left_r):
                match = next((i for i, cv in enumerate(unmatched_c)
                              if _same_shape(name, rv, cv) and "difference" not in text_verdict(name, rv, cv)), None)
                if match is None:
                    continue
                left_r.remove(rv)
                cv = unmatched_c.pop(match)
                slight += 1
                text_classes[(ref_name, name, text_verdict(name, rv, cv).get("kind", "equal"))] += 1
                if len(samples_slight) < 3:
                    samples_slight.append({"key": k, "ref": rv, "rust": cv})
            for rv in list(left_r):
                match = next((i for i, cv in enumerate(unmatched_c) if _same_shape(name, rv, cv)
                              and "difference" not in TEXT_VERDICTS.get(
                                  NAMED_AGAIN.get((name, _row_text(name, rv), _row_text(name, cv))),
                                  {"difference": "not compared"})), None)
                if match is None:
                    continue
                left_r.remove(rv)
                unmatched_c.pop(match)
                written_out_rows[(ref_name, name)] += 1
            for rv in left_r:
                substantive += 1
                text_classes[(ref_name, name, "substantive")] += 1
                match = next((i for i, cv in enumerate(unmatched_c) if _same_shape(name, rv, cv)), None)
                cv = unmatched_c.pop(match) if match is not None else None
                if len(samples_sub) < 3:
                    entry = {"kind": "contract-diff", "key": k, "ref": rv, "rust": cv}
                    if cv is not None:
                        entry.update(_from_difference(_row_text(name, rv), _row_text(name, cv)),
                                     difference=text_verdict(name, rv, cv).get("difference"))
                        del entry["ref"], entry["rust"]
                    samples_sub.append(entry)
        return slight, substantive, samples_slight, samples_sub

    if name == "selected.rows":
        rmap = defaultdict(list)
        cmap = defaultdict(list)
        for k, v in ref_rows:
            rmap[json.dumps(k, sort_keys=True)].append(v)
        for k, v in cand_rows:
            cmap[json.dumps(k, sort_keys=True)].append(v)
        for k in set(rmap) - set(cmap):
            substantive += len(rmap[k])
            if len(samples_sub) < 3:
                samples_sub.append({"kind": "missing-key", "key": k})
        for k in set(cmap) - set(rmap):
            substantive += len(cmap[k])
            if len(samples_sub) < 3:
                samples_sub.append({"kind": "extra-key", "key": k})
        for k in sorted(set(rmap) & set(cmap)):
            rem_r, rem_c = pair_values_multiset(rmap[k], cmap[k])
            if not rem_r and not rem_c:
                continue
            unmatched_c = list(rem_c)
            for rv in rem_r:
                matched_idx = None
                for idx, cv in enumerate(unmatched_c):
                    if (
                        isinstance(rv, list) and isinstance(cv, list)
                        and len(rv) == 3 and len(cv) == 3
                        and is_lib_path(rv[0]) and is_lib_path(cv[0])
                        and same_lib_declaration(rv[0], rv[1], rv[2], cv[0], cv[1], cv[2])
                    ):
                        matched_idx = idx
                        break
                if matched_idx is not None:
                    cv = unmatched_c.pop(matched_idx)
                    slight += 1
                    if len(samples_slight) < 3:
                        samples_slight.append({"key": k, "ref": rv, "rust": cv, "kind": "same-lib-decl-offset"})
                else:
                    substantive += 1
                    if len(samples_sub) < 3:
                        samples_sub.append({"kind": "target-diff", "key": k, "ref": rv, "rust": unmatched_c[0] if unmatched_c else None})
            if unmatched_c:
                substantive += len(unmatched_c)
                if len(samples_sub) < 3:
                    samples_sub.append({"kind": "extra-target", "key": k, "rust": unmatched_c[0]})
        return slight, substantive, samples_slight, samples_sub

    if name == "file.rows":
        rc = Counter(json.dumps([k, v], sort_keys=True) for k, v in ref_rows)
        cc = Counter(json.dumps([k, v], sort_keys=True) for k, v in cand_rows)
        if rc == cc:
            return slight, substantive, samples_slight, samples_sub
        for raw, cnt in (rc - cc).items():
            substantive += cnt
            if len(samples_sub) < 3:
                samples_sub.append({"kind": "missing-file", "row": raw[:260]})
        for raw, cnt in (cc - rc).items():
            substantive += cnt
            if len(samples_sub) < 3:
                samples_sub.append({"kind": "extra-file", "row": raw[:260]})
        return slight, substantive, samples_slight, samples_sub

    if name in MULTISET_FILES:
        rc = Counter(json.dumps([k, v], sort_keys=True) for k, v in ref_rows)
        cc = Counter(json.dumps([k, v], sort_keys=True) for k, v in cand_rows)
        if rc == cc:
            return slight, substantive, samples_slight, samples_sub
        rem_r = rc - cc
        rem_c = cc - rc
        if name == "unknown.rows":
            r_by_k = defaultdict(list)
            c_by_k = defaultdict(list)
            for raw, cnt in rem_r.items():
                k, v = json.loads(raw)
                ks = json.dumps(k, sort_keys=True)
                for _ in range(cnt):
                    r_by_k[ks].append(v)
            for raw, cnt in rem_c.items():
                k, v = json.loads(raw)
                ks = json.dumps(k, sort_keys=True)
                for _ in range(cnt):
                    c_by_k[ks].append(v)
            for ks in sorted(set(r_by_k) | set(c_by_k)):
                rvs = r_by_k.get(ks, [])
                cvs = list(c_by_k.get(ks, []))
                for rv in rvs:
                    idx = next((i for i, cv in enumerate(cvs) if same_unknown_value_with_lib_identity(rv, cv)), None)
                    if idx is not None:
                        cvs.pop(idx)
                        slight += 1
                        if len(samples_slight) < 3:
                            samples_slight.append({"kind": "same-lib-decl-offset", "key": ks})
                    else:
                        substantive += 1
                        if len(samples_sub) < 3:
                            samples_sub.append({"kind": "missing-unknown", "key": ks, "ref": str(rv)[:220]})
                for cv in cvs:
                    substantive += 1
                    if len(samples_sub) < 3:
                        samples_sub.append({"kind": "extra-unknown", "key": ks, "rust": str(cv)[:220]})
            return slight, substantive, samples_slight, samples_sub
        for raw, cnt in rem_r.items():
            substantive += cnt
            if len(samples_sub) < 3:
                samples_sub.append({"kind": "missing", "row": raw[:260]})
        for raw, cnt in rem_c.items():
            substantive += cnt
            if len(samples_sub) < 3:
                samples_sub.append({"kind": "extra", "row": raw[:260]})
        return slight, substantive, samples_slight, samples_sub

    if name in INDEXED_PAYLOAD_FILES:
        rmap = defaultdict(list)
        cmap = defaultdict(list)
        for k, v in ref_rows:
            rmap[json.dumps(k, sort_keys=True)].append(v)
        for k, v in cand_rows:
            cmap[json.dumps(k, sort_keys=True)].append(v)
        for k in set(rmap) - set(cmap):
            substantive += len(rmap[k])
            if len(samples_sub) < 3:
                samples_sub.append({"kind": "missing", "key": k})
        for k in set(cmap) - set(rmap):
            substantive += len(cmap[k])
            if len(samples_sub) < 3:
                samples_sub.append({"kind": "extra", "key": k})
        for k in set(rmap) & set(cmap):
            rvs, cvs = rmap[k], cmap[k]
            def strip_seq(v):
                if isinstance(v, list) and len(v) >= 2 and isinstance(v[0], int):
                    return v[1:]
                return v
            r_pay = Counter(json.dumps(strip_seq(v), sort_keys=True) for v in rvs)
            c_pay = Counter(json.dumps(strip_seq(v), sort_keys=True) for v in cvs)
            if r_pay == c_pay:
                # object keys are sorted: the two sides write them in different order
                ordered = lambda rows: sorted(json.dumps(v, sort_keys=True) for v in rows)
                numbered = sum(a != b for a, b in zip(ordered(rvs), ordered(cvs)))
                if numbered:
                    substantive += numbered
                    if len(samples_sub) < 3:
                        samples_sub.append({"kind": "position-number", "key": k, "ref": rvs[0], "rust": cvs[0]})
            elif name == "extension-limit.rows":
                def canonical_ext_limit(v):
                    p = strip_seq(v)
                    if isinstance(p, list) and len(p) == 2 and isinstance(p[1], dict):
                        sc = {sk: sorted(sv) if isinstance(sv, list) else sv for sk, sv in p[1].items()}
                        return [p[0], sc]
                    return p
                r_norm = Counter(json.dumps(canonical_ext_limit(v), sort_keys=True) for v in rvs)
                c_norm = Counter(json.dumps(canonical_ext_limit(v), sort_keys=True) for v in cvs)
                if r_norm == c_norm:
                    substantive += len(rvs)
                    if len(samples_sub) < 3:
                        samples_sub.append({"kind": "position-number-or-scope-order", "key": k, "ref": rvs[0], "rust": cvs[0]})
                else:
                    diff_cnt = sum((r_norm - c_norm).values()) + sum((c_norm - r_norm).values())
                    substantive += diff_cnt
                    if len(samples_sub) < 3:
                        samples_sub.append({"kind": "payload-diff", "key": k, "ref": rvs[0], "rust": cvs[0]})
            else:
                diff_cnt = sum((r_pay - c_pay).values()) + sum((c_pay - r_pay).values())
                substantive += diff_cnt
                if len(samples_sub) < 3:
                    samples_sub.append({"kind": "payload-diff", "key": k, "ref": rvs[0], "rust": cvs[0]})
        return slight, substantive, samples_slight, samples_sub

    # Default multiset comparison preserving multiplicity (no dict collapse).
    rc = Counter(json.dumps([k, v], sort_keys=True) for k, v in ref_rows)
    cc = Counter(json.dumps([k, v], sort_keys=True) for k, v in cand_rows)
    if rc == cc:
        return slight, substantive, samples_slight, samples_sub

    r_by_k = defaultdict(list)
    c_by_k = defaultdict(list)
    for raw, cnt in (rc - cc).items():
        k, v = json.loads(raw)
        ks = json.dumps(k, sort_keys=True)
        for _ in range(cnt):
            r_by_k[ks].append((k, v))
    for raw, cnt in (cc - rc).items():
        k, v = json.loads(raw)
        ks = json.dumps(k, sort_keys=True)
        for _ in range(cnt):
            c_by_k[ks].append((k, v))
    for ks in sorted(set(r_by_k) | set(c_by_k)):
        rvs = r_by_k.get(ks, [])
        cvs = list(c_by_k.get(ks, []))
        for k_obj, rv in rvs:
            matched_idx = None
            kind = None
            for idx, (_, cv) in enumerate(cvs):
                if name == "legacy.rows" and is_legacy_lib_identity_only(rv, cv):
                    matched_idx = idx
                    kind = "same-lib-decl-offset"
                    break
                if name == "explanation.rows" and same_unknown_value_with_lib_identity(rv, cv):
                    matched_idx = idx
                    kind = "same-lib-decl-offset"
                    break
                if name == "report.rows" and is_report_sig_whitespace_only(k_obj, rv, cv):
                    matched_idx = idx
                    kind = "report-sig-whitespace"
                    break
            if matched_idx is not None:
                cvs.pop(matched_idx)
                slight += 1
                if len(samples_slight) < 3:
                    samples_slight.append({"key": ks, "kind": kind})
            else:
                substantive += 1
                if len(samples_sub) < 3:
                    samples_sub.append({"kind": "value-diff", "key": ks, "ref": str(rv)[:220], "rust": str(cvs[0][1])[:220] if cvs else None})
        for _, cv in cvs:
            substantive += 1
            if len(samples_sub) < 3:
                samples_sub.append({"kind": "extra-row", "key": ks, "rust": str(cv)[:220]})
    return slight, substantive, samples_slight, samples_sub

per_input = []
total_slight = 0
total_substantive = 0
total_files_checked = 0
slight_kinds = defaultdict(int)
contested_counts = defaultdict(int)
text_classes = defaultdict(int)
written_out_rows = defaultdict(int)
key_orders = defaultdict(lambda: {"rows": 0, "first": None})
link_sources_moved = {}
# per kind of row: how many are wrong on the compared captures, and the first examples
by_kind = defaultdict(lambda: {"rows": 0, "examples": []})

for target, ref in refs:
    r_root = ref_dir / f"{ref}-candidate"
    c_root = cand_dir / f"{ref}-candidate"
    rs = json.loads((r_root / "stats.json").read_text())
    cs = json.loads((c_root / "stats.json").read_text())

    r_names = {p.name for p in r_root.glob("*.rows")}
    c_names = {p.name for p in c_root.glob("*.rows")}
    if not r_names or not c_names:
        raise SystemExit(
            f"FAIL: missing .rows files for {ref} (ref={len(r_names)}, rust={len(c_names)})"
        )
    all_names = sorted(r_names | c_names)

    in_slight = 0
    in_sub = 0
    file_report = {}

    if cs.get("violations"):
        in_sub += len(cs["violations"])
        file_report["violations"] = cs["violations"]

    # Stable stats gate (docs/rust-port.md:85).
    stats_diffs = []
    if rs.get("revision") != cs.get("revision"):
        stats_diffs.append(f"revision: ref={rs.get('revision')} rust={cs.get('revision')}")
    if rs.get("counts") != cs.get("counts"):
        stats_diffs.append(f"counts differ: ref={rs.get('counts')} rust={cs.get('counts')}")
    for fld in ("nodes", "edges", "diagnostics"):
        if rs.get(fld) != cs.get(fld):
            stats_diffs.append(f"{fld}: ref={rs.get(fld)} rust={cs.get(fld)}")
    r_inv, c_inv = norm_invariants(rs), norm_invariants(cs)
    if r_inv != c_inv:
        stats_diffs.append(f"invariants: ref={r_inv} rust={c_inv}")
    if rs.get("fingerprint") != cs.get("fingerprint"):
        stats_diffs.append(f"fingerprint: ref={rs.get('fingerprint')} rust={cs.get('fingerprint')}")
    for side, st in (("ref", rs), ("rust", cs)):
        d = st.get("digest", "")
        if not (isinstance(d, str) and len(d) == 64 and all(ch in "0123456789abcdef" for ch in d)):
            stats_diffs.append(f"{side} digest malformed: {d!r}")
    if stats_diffs:
        in_sub += len(stats_diffs)
        file_report["stats_diffs"] = stats_diffs

    # Equivalent digest inputs check across all 23 .rows files.
    print(f"reading rows of {ref}")
    rows_digest_ref = canonical_digest_of_rows_dir(r_root)
    rows_digest_cand = canonical_digest_of_rows_dir(c_root)
    rows_digest_equal = rows_digest_ref == rows_digest_cand

    compare_texts(ref, r_root, c_root)
    for name in all_names:
        total_files_checked += 1
        r_rows = load_rows(r_root / name)
        c_rows = load_rows(c_root / name)
        key_rows, first_keys, name_maps = key_order_rows(name, r_rows, c_rows)
        if key_rows:
            found = key_orders[name]
            found["rows"] += key_rows
            found["first"] = found["first"] or dict(first_keys, capture=ref)
        if name == "link.rows":
            r_rows, c_rows, link_sources_moved[ref] = links_by_source(r_rows, c_rows)
        sl, sb, s_sl, s_sb = classify_file(ref, name, r_rows, c_rows)
        slight_kinds[name] += sl
        if name_maps:
            sb += len(name_maps)
            s_sb = name_maps[:3] + s_sb
        print(f"compared {ref}/{name}")
        if sb:
            found = by_kind[name]
            found["rows"] += sb
            examples = [dict(e, kind=s["kind"]) for s in s_sb for e in s.get("examples", [s])]
            found["examples"] += [dict(e, capture=ref) for e in examples[: 3 - len(found["examples"])]]
        in_slight += sl
        in_sub += sb
        if sl or sb:
            file_report[name] = {
                "ref_rows": len(r_rows),
                "rust_rows": len(c_rows),
                "slight": sl,
                "substantive": sb,
                "samples_slight": s_sl,
                "samples_substantive": s_sb,
            }

    total_slight += in_slight
    total_substantive += in_sub
    per_input.append({
        "target": target,
        "ref": ref,
        "rows_files_ref": len(r_names),
        "rows_files_rust": len(c_names),
        "slight": in_slight,
        "substantive": in_sub,
        "ts7_wall_ms": rs["measurement"]["wallMs"],
        "rust_wall_ms": cs["measurement"]["wallMs"],
        "rust_peak_kib": cs["measurement"]["processPeakKiB"],
        "nodes_ref": rs["nodes"],
        "nodes_rust": cs["nodes"],
        "edges_ref": rs["edges"],
        "edges_rust": cs["edges"],
        "fingerprint_equal": rs.get("fingerprint") == cs.get("fingerprint"),
        "rows_digest_ref": rows_digest_ref,
        "rows_digest_rust": rows_digest_cand,
        "rows_digest_equal": rows_digest_equal,
        "violations_rust": cs.get("violations", []),
        "diffs": file_report,
    })
    print(
        f"{target}:{ref}  slight={in_slight}  substantive={in_sub}  "
        f"fp_eq={rs.get('fingerprint') == cs.get('fingerprint')}  "
        f"counts_eq={rs.get('counts') == cs.get('counts')}  "
        f"rows_digest_eq={rows_digest_equal}  "
        f"nodes={rs['nodes']}->{cs['nodes']}  edges={rs['edges']}->{cs['edges']}  "
        f"wall={rs['measurement']['wallMs']:.0f}ms->{cs['measurement']['wallMs']:.0f}ms  "
        f"peakRSS={cs['measurement']['processPeakKiB']//1024}MiB"
    )

# Which exports changed between two revisions is a set: the order of the rows is judged file by file.
# Operational test of "slight": changed-export sets within each backend across revision pairs (FAIL on mismatch).
def export_sig_map(root):
    m = defaultdict(list)
    for k, v in load_rows(root / "export-signature.rows"):
        m[(k[0], k[1])].append(tuple(v) if isinstance(v, list) else v)
    return {k: sorted(vs) for k, vs in m.items()}

def changed_exports(before, after):
    return {k for k in set(before) | set(after) if before.get(k) != after.get(k)}

pair_checks = []
pair_mismatches = 0
for label, a, b in [(p["label"], p["base"], p["head"]) for p in MANIFEST.get("pairs", [])]:
    if a not in chosen or b not in chosen:
        continue
    ts7_delta = changed_exports(export_sig_map(ref_dir / f"{a}-candidate"), export_sig_map(ref_dir / f"{b}-candidate"))
    rust_delta = changed_exports(export_sig_map(cand_dir / f"{a}-candidate"), export_sig_map(cand_dir / f"{b}-candidate"))
    only_ts7 = sorted(ts7_delta - rust_delta)
    only_rust = sorted(rust_delta - ts7_delta)
    mm = len(only_ts7) + len(only_rust)
    pair_mismatches += mm
    pair_checks.append({
        "pair": label,
        "ts7_changed": len(ts7_delta),
        "rust_changed": len(rust_delta),
        "only_ts7": only_ts7[:10],
        "only_rust": only_rust[:10],
        "mismatch_count": mm,
    })
    print(f"changed-exports {label}: ts7={len(ts7_delta)} rust={len(rust_delta)} only_ts7={len(only_ts7)} only_rust={len(only_rust)}")

total_substantive += pair_mismatches

summary = {
    "checked_rows_files": total_files_checked,
    "total_slight": total_slight,
    "total_substantive": total_substantive,
    "pair_mismatches": pair_mismatches,
    "per_input": per_input,
    "changed_export_pairs": pair_checks,
    "slight_by_kind": dict(slight_kinds),
    "contested_rows": dict(contested_counts),
    "written_out_name_rows_open": {f"{ref} {name}": n for (ref, name), n in written_out_rows.items()},
    "text_classes": {f"{ref} {name} {kind}": n for (ref, name, kind), n in sorted(text_classes.items())},
    "key_order_rows_by_kind": dict(key_orders),
    "link_sources_out_of_place_unchecked": link_sources_moved,
}
out_json.write_text(json.dumps(summary, indent=2) + "\n")
print("Wrote", out_json)

print("=== Slight rows (signature or type text laid out differently, and the other accepted classes) by kind")
for name, count in sorted(slight_kinds.items()):
    if count:
        print(f"{name}: {count}")
print("=== Named exceptions accepted as slight:", dict(contested_counts) or "none")
print(f"=== {WRITTEN_OUT_NAME} written out where TypeScript prints the name (OPEN before the cutover, not slight)")
for _, ref in refs:
    if ref in WRITTEN_OUT_CAPTURES:
        print(ref, {name: written_out_rows[(ref, name)] for name in TEXT_ROWS})
print("=== Differing texts of signature, export signature, arity and type rows, by capture, kind and class")
for (ref, name, kind), count in sorted(text_classes.items()):
    print(f"{ref} {name} {kind}: {count}")
print("=== Rows whose object keys are in another order (not failed), by kind, with the first such keys")
for name, found in sorted(key_orders.items()):
    print(f"{name}: {found['rows']} {json.dumps(found['first'])[:300]}")
if not key_orders:
    print("none")
print("=== Link sources in another place than the reference's (NOT CHECKED):",
      ", ".join(f"{ref}: {moved}" for ref, moved in link_sources_moved.items()) or "no link rows")
print("=== Rows out of place or different, by kind (a row can count for its place and again for its position number), with the first three examples")
for name, found in sorted(by_kind.items()):
    print(f"{name}: {found['rows']}")
    for example in found["examples"]:
        print("    " + json.dumps(example)[:1800])

if total_substantive > 0:
    raise SystemExit(
        f"STOP: {total_substantive} substantive differences found across {len(refs)} of {len(all_refs)} captures "
        f"(slight={total_slight}, pair_mismatches={pair_mismatches})"
    )
if partial:
    print(
        f"NOT A PASS: no substantive difference on the {len(refs)} chosen captures; "
        f"the other {len(all_refs) - len(refs)} and the unit tests did not run."
    )
    raise SystemExit(2)
print(
    f"PASS: 0 substantive differences across all {len(all_refs)} captures "
    f"({total_files_checked} .rows files checked, slight={total_slight}, pair_mismatches=0)."
)
PY
