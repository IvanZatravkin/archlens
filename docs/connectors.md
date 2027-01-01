# Data connectors and capture kit

ArchLens reads inert, project-produced files through one connector layer in `src/connectors/`. ArchLens analysis never executes analysed target code, configuration, plugins or capture scripts.

## Manifests and CLI flags

One flag, `--inputs <manifest>`, replaces `--coverage` and `--coverage-root` on `archlens-pictures`, and is also accepted by `archlens-review` and `archlens-report`. Those CLIs also accept `--inputs-base <manifest>` beside `--inputs` to supply base-revision runtime profiles (`runtime-delta`), timing spans or gate outcomes.

- **`archlens-inputs.json` (`InputsManifest`):** Lists project inputs with `kind`, `path`, `sha256`, `revision`, `command`, `toolVersions` and `createdAt`.
- **`runtime.json` (`RuntimeManifest`):** Produced by the capture kit for runtime profiles; lists `cpuProfilePath`, optional `coveragePath`, `bundles[]` (`.js` + `.js.map`), `sourceRoot` and SHA-256 digests. Can be passed directly via `--inputs runtime.json` or referenced as a `runtime` entry in `archlens-inputs.json`.
- **`--allow-revision-mismatch`:** By default, any connector whose input revision disagrees with the capture head stops the run. Pass `--allow-revision-mismatch` to proceed while keeping the mismatch recorded in the check output.
- **`--allow-external-inputs`:** In Rust `archlens report` and `archlens review`, `--inputs` and `--inputs-base` refuse files whose real path lies outside the manifest's own folder unless `--allow-external-inputs` is passed.

Existing users of `--coverage` pass a one-line manifest instead:

```json
{
  "schemaVersion": 1,
  "revision": "3af17adbd",
  "inputs": [
    {
      "kind": "istanbul-coverage",
      "path": "coverage-final.json",
      "sha256": "<sha256-hex>"
    }
  ]
}
```

### Suite ids for outcome pairing

`gates` entries, and `test-results`, `jest-json` and `playwright-json` entries, may set `suite` to an id made of letters, digits, `-`, `_` and `.`. The outcome grid pairs a gate or test file across base and head by this id, so the files can be renamed freely. Without ids it pairs by file basename, which misattributes when two files share a basename.

- Ids are unique within one manifest per outcome bucket (`gates`; or `test-results`, `jest-json` and `playwright-json` together); a duplicate is rejected and names both entries.
- Within a bucket, every entry sets `suite` or none does.
- If one side sets ids for a kind and the other does not, the outcome check fails and names both sources. Pairing then falls back to basenames.

```json
{
  "schemaVersion": 1,
  "revision": "3af17adbd",
  "inputs": [
    { "kind": "gates", "path": "ci/gates-after.json", "sha256": "<sha256-hex>", "suite": "smoke" },
    { "kind": "test-results", "path": "ci/unit-after.json", "sha256": "<sha256-hex>", "suite": "unit" }
  ]
}
```

## Connector registry and shared checks

All connectors register in `src/connectors/registry.ts` and return a versioned `ConnectorResult` (`src/connectors/model.ts`) with pure parsing separated from Node filesystem reads (`src/connectors/host.ts`).

Every connector reports checks in the same words (`src/connectors/checks.ts`):

- **Revision:** `matched`, `mismatch`, `unchecked` or `missing` (`Revision: ...`).
- **Content:** `embedded-source` (compares source-map `sourcesContent` against captured blobs), `path-and-line-bounds` (verifies paths exist in capture and line numbers fit inside the captured file), or `not-available` (`Content check: ...`).
- **Presence & size/schema:** `present` / `missing` / `unreadable`, and `accepted` / `too-large` / `unknown-format`. Files are `stat`-checked against a 64 MiB cap before reading so oversized captures are refused without half-reading.
- **Missing inputs:** Every absent or unreadable optional input appears in `checks.missingInputs` and `statusLines` as `Missing input: <target> (<impact>).`.

## Registered connectors

| Connector id | Accepts kinds | What it reads | Content check |
|---|---|---|---|
| `runtime` | `runtime`, `runtime-manifest`, `cpuprofile`, `v8-coverage`, `source-map` | `runtime.json`, V8 `.cpuprofile`, V8 precise coverage, `.js` bundles & VLQ `.js.map` | `embedded-source` |
| `istanbul-coverage` | `istanbul-coverage`, `coverage` | Istanbul `coverage-final.json` | `path-and-line-bounds` |
| `git-history` | `git-history` | Immutable first-parent Git history (`--no-ext-diff`, hooks disabled) | `not-available` |
| `authored-diagrams` | `authored-diagrams`, `links-yaml` | `.links.yaml` diagram link claims (`src/diagram/links.ts`) | `path-and-line-bounds` |
| `test-results` | `test-results`, `jest-json`, `playwright-json` | Jest JSON and Playwright JSON (durations, failures, optional `test -> files`) | `path-and-line-bounds` |
| `trace-spans` | `trace-events` | Chrome Trace Event JSON (`M`, `X`, `B`/`E`, `i`, `unmeasured`, `resolutionUs`, `file`/`line`) | `path-and-line-bounds` |
| `gates` | `gates` | Generic pass/fail gate JSON (`schemaVersion: 1`, `gates[]`) | `not-available` |
| `gpu-frame` | `gpu-frame` | Inert GPU frame JSON (backend, `scope`, scenario, `measured` flags, ordered passes with `recordedOps`/`encodedPasses` and anchors) | `path-and-line-bounds` |

The CLI validates imported `git-history` but does not use it as review chronology; run `archlens-review --history` to include chronology. For `archlens-pictures --view coverage`, missing or oversized `trace-events`, `gates`, and `gpu-frame` inputs do not block coverage output because they do not supply coverage. Revision mismatches and invalid required inputs still fail.

### `gpu-frame` JSON shape (synthetic audio visualizer example)

Projects emitting pass counts or coalescing probes write a standalone JSON file and reference it from `archlens-inputs.json` with `"kind": "gpu-frame"`. Fields excluded by `measured` (such as `durationUs` when `timestamps: false`) must stay omitted and render as `unmeasured`, never `0`. `scope: "partial"` marks a single-subsystem probe so it cannot be read as the whole frame:

```json
{
  "schemaVersion": 1,
  "revision": "3af17adbd",
  "backend": "webgpu",
  "scope": "partial",
  "scenario": { "fixture": "synth-pad-48khz", "width": 1024, "height": 256, "dpr": 1, "frameIndex": 0 },
  "measured": { "passCounts": true, "timestamps": false, "resourceAccesses": false },
  "passes": [
    {
      "id": "fft-spectrum",
      "kind": "render-pass",
      "recordedOps": 64,
      "encodedPasses": 1,
      "target": "spectrum-tex",
      "loadOp": "clear",
      "anchor": { "file": "src/audio/spectrum_pass.rs", "line": 42 }
    }
  ]
}
```

## Capture kit (producing `runtime.json` and `archlens-inputs.json`)

Projects copy `tools/capture-kit/` into their own repository and run the scripts themselves on a clean checkout with a production-like build (`.js` + `.js.map` with `sourcesContent` embedded) and a fixed golden-path scenario. ArchLens never executes any script in `tools/capture-kit/` (`src/` is forbidden from importing it in `scripts/architecture-gate.cjs`):

- **Browser apps (`browser-probe.cjs`):** Launches headed Chrome (`xvfb-run` on headless Linux) over CDP at a `100` µs sampling interval with V8 precise coverage (`callCount: true, detailed: true`), runs the scenario window, copies `.js` and `.js.map` bundles, and writes `runtime.json` plus `archlens-inputs.json`.
- **Node apps (`node-capture.cjs`):** Runs the project's Node command with `--cpu-prof` and `NODE_V8_COVERAGE`, collects raw `.cpuprofile`, V8 `coverage.json`, and `--bundle-dir` `.js`/`.js.map` files without transforming them, and writes `runtime.json` plus `archlens-inputs.json`.
- **Test suites (`test-capture.cjs`):** Runs Jest or Playwright with its JSON reporter (and optional `--per-test-coverage` per-file runs) and writes `test-results.json` plus `archlens-inputs.json`.

See [tools/capture-kit/README.md](../tools/capture-kit/README.md) for script flags and caveats.
