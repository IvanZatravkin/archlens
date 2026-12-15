# ArchLens Capture Kit

Copy this folder into your project and run the scripts yourself on a clean checkout. **ArchLens analysis never executes any script in this kit** — ArchLens only reads the inert output files and manifests (`runtime.json`, `archlens-inputs.json`) that you pass via `--inputs`.

## Prerequisites

1. **Clean checkout** at the Git revision you want to analyze.
2. **Production-like build with source maps** (`.js` + `.js.map` files; source maps should embed `sourcesContent` so ArchLens can verify captured source blobs).
3. **One fixed golden-path scenario** for browser/Node profiling so runs remain comparable.

## Scripts

### 1. Browser probe (`browser-probe.cjs`)

Adapted from a sample game project's CDP battle profile probe. Launches headed Chrome (under `xvfb-run` on headless Linux), sets V8 sampling interval to `100` µs, enables V8 precise coverage (`callCount: true, detailed: true`), runs your scenario setup, resets coverage once at the start of the measured window, captures `.cpuprofile` + `coverage.json`, copies bundles and `.js.map` files into `bundle/`, and writes `runtime.json` and `archlens-inputs.json`.

```sh
node capture-kit/browser-probe.cjs \
  --repo . \
  --dist dist \
  --scenario ./profile-scenario.cjs \
  --out ./archlens-capture
```

`profile-scenario.cjs` exports `setup(page, ctx)` and `window(page, ctx)` (or omit `--scenario` to wait `--window <sec>` after page load).

### 2. Node wrapper (`node-capture.cjs`)

Runs a Node command with `--cpu-prof` and `NODE_V8_COVERAGE`, collects the raw `.cpuprofile` and V8 `coverage.json` plus `--bundle-dir` `.js`/`.js.map` files without converting them, and writes `runtime.json` and `archlens-inputs.json`.

```sh
node capture-kit/node-capture.cjs \
  --repo . \
  --bundle-dir dist \
  --out ./archlens-capture \
  -- node dist/cli/main.js --help
```

### 3. Test wrapper (`test-capture.cjs`)

Runs Jest or Playwright with its JSON reporter and writes `test-results.json` plus `archlens-inputs.json`. Add `--per-test-coverage` to run each test file individually with coverage and emit `test-file-coverage.json` (`test -> files` mapping).

```sh
node capture-kit/test-capture.cjs --repo . --framework jest --per-test-coverage --out ./archlens-tests
```

## Passing outputs to ArchLens

```sh
node dist/cli/pictures.js \
  --report reviews/pr \
  --view coverage \
  --inputs ./archlens-capture/archlens-inputs.json \
  --out reviews/pr/pictures/coverage
```

## Caveats

- Sampling at `100` µs and enabling V8 precise coverage adds runtime overhead and can prevent some V8 function inlining. Use **shares** within a profile rather than raw millisecond totals across runs.
- In browser apps that offload logic to Web Workers, CDP attached to the main page target sees only the page thread unless you build a single-thread/page-mode profile build (`WORKER_CORE=0`).
