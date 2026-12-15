# Agent-Picture and View Quality Loop (`tools/agent-eval/`)

This tool runs the iterative evaluation loop for ArchLens views: generic grading against typed sealed keys, text-arm reachability checks, free-recall claim and perturbation gates, calibrated vision judging, and per-view scorecards.

## Boundary and Custody

- **Hand-run only.** This tool sends pictures and cards made from a project's source to a model. It runs only when a maintainer starts it by hand, and only on a project whose agents already read that source.
- **Never run in checks, CI or product code.** It never runs in `pnpm run check`, in CI, or from `src/`. The `scripts/architecture-gate.cjs` rule `source-does-not-import-agent-eval` forbids anything in `src/` from importing `tools/agent-eval/`.
- **Sealed answer keys stay outside the repository.** Answer keys are read only from `--keys <dir>` outside Git (`assertOutsideRepo`). Never copy keys into cells, run logs, scorecards, or output, and never print a key.
- **Cells, run logs, and outputs live in scratch folders outside Git.**

## Tools

### 1. Build isolated cells outside Git (`cells.mjs`)

```bash
node tools/agent-eval/cells.mjs --round <round-dir> --out /tmp/eval-cells [--reps 5] [--views VO,VP]
```

Supports both `questions/<view>.md` and `questions/questions-<view>.md`, image+cards arms (`<view>-P.png` + `<view>-cards/`), and text arms (`<view>-RJ.txt`, `<view>-RF.txt`, `<view>-RS.txt`, `<view>-raw.txt`).

### 2. Run readers across cells (`run.mjs`)

```bash
node tools/agent-eval/run.mjs --cells /tmp/eval-cells --out /tmp/eval-runs \
  [--runner claude|gemini] [--model claude-haiku-5-5] [--reps 5] [--parallel 2]
```

- **Claude (`--runner claude`):** `claude -p --model <id> --tools Read --output-format json` (e.g. `claude-haiku-5-5`, `claude-sonnet-4-5`).
- **Gemini (`--runner gemini`):** `agy --agent reader --model <id> --output-format json` (`read_file` only).

### 3. Generic typed grader (`grade.mjs`)

Grades runs using typed keys (`set`, `number` with tolerance, `ranked_list`, `enum`) with no per-round `facts.json` vocabulary and no hardcoded `b`-suffix exact assumption. Key files in `--keys` may be JSON (`key-<view>.json`) or Markdown (`key-<view>.md`, inline `[type, surface, w=...]` tags or `## Qn` field blocks).

```bash
node tools/agent-eval/grade.mjs --round <round-dir> --runs /tmp/eval-runs --keys /tmp/sealed-keys \
  [--out /tmp/eval-scores.json] [--summary-out /tmp/eval-summary.json] \
  [--exact 7-10] [--weights '*a=0.5,*b=0.5'] [--tolerance 1] [--ref RJ]
```

#### Cycle 7–10 regression commands

```bash
node tools/agent-eval/grade.mjs --round /tmp/eval-rounds/cycle7 \
  --keys <cycle7-keys> --out /tmp/c7-scores.json --exact 5b,6b,7b,8b --weights '*a=0.5,*b=0.5' --ref R
node tools/agent-eval/grade.mjs --round /tmp/eval-rounds/cycle8 \
  --keys <cycle8-keys> --out /tmp/c8-scores.json --exact 7-10 --ref R
node tools/agent-eval/grade.mjs --round /tmp/eval-rounds/cycle9 \
  --keys <cycle9-keys> --out /tmp/c9-scores.json --exact 7-10 --ref RJ
node tools/agent-eval/grade.mjs --round /tmp/eval-rounds/cycle10 \
  --keys <cycle10-keys> --out /tmp/c10-scores.json --exact 7-10 --tolerance 1 --ref RF
```

### 4. Text-arm reachability check (`reachability.mjs`)

Proves each sealed key is reachable/derivable from each text arm actually built from `*.txt` material and its attached `cards/`, without printing any key or derived answer. A key with no questions fails rather than passing with zero checks:

```bash
node tools/agent-eval/reachability.mjs --round <round-dir> --keys /tmp/sealed-keys [--views VO,VP] [--strict-derive]
```

### 5. Free-recall claims (`claims.mjs`) & perturbation (`perturbation.mjs`)

```bash
node tools/agent-eval/claims.mjs --image /tmp/view.png --facts /tmp/view.facts.json --out /tmp/claims.json \
  [--runner claude] [--model claude-haiku-5-5] [--min-precision 0.8] [--min-recall 0.5]

node tools/agent-eval/perturbation.mjs --before /tmp/before.png --after /tmp/after.png --spec /tmp/perturb.json \
  --out /tmp/perturb-score.json [--runner claude] [--model claude-haiku-5-5]
```

### 6. Vision judge (`vision-judge.mjs`)

```bash
# Screenshot critique against rubric
node tools/agent-eval/vision-judge.mjs --mode critique --image /tmp/view.png --out /tmp/critique.json --runner claude

# Calibration against gold set of owner verdicts (floor 0.75, double-pass position swap; bound to runner and model)
node tools/agent-eval/vision-judge.mjs --mode calibrate --gold /tmp/gold.json --out /tmp/calibration.json --runner claude

# Pairwise ranking (requires >= 3 candidates and calibration >= floor)
node tools/agent-eval/vision-judge.mjs --mode rank --candidates /tmp/candidates.json --calibration /tmp/calibration.json --out /tmp/rank.json
```

### 7. Per-view scorecard (`scorecard.mjs`)

Writes scorecard JSON and self-contained HTML (pictures first, scorecard details expandable, both surfaces, thresholds, rounds, open defects, logged changes, and decision). Critiques need first impression, hottest item, valid defect records, and a 0–5 score for every active rubric axis. Both outputs distinguish missing critique or hard-gate evidence from a complete critique with blocking defects; saved critiques without explicit completeness evidence require a renewed critique, and missing evidence cannot advance to owner review:

```bash
node tools/agent-eval/scorecard.mjs --input /tmp/scorecard-input.json --json-out /tmp/scorecard.json --html-out /tmp/scorecard.html
```
