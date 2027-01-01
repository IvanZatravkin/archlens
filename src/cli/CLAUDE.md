# src/cli
CLI binaries, host input/runtime adapters, WGSL/Rust parser loaders, and persistent analysis/bundle caches.

## What lives here
- `main.ts`, `atlas.ts`: legacy review (`archlens`) and atlas (`archlens-atlas`) commands.
- `review.ts`, `report.ts`: shims for `review-ts.ts`/`report-ts.ts` (folder-tree/report CLIs; `--timings`, `--no-html`, `--strict`).
- `serve.ts`, `summaries.ts`, `diagram.ts`, `pictures.ts`: shims for `*-ts.ts` server, summary, diagram, and PNG CLIs (`renderSvgToPng`).
- `launch.ts`, `run.ts`: opt-in `ARCHLENS_ENGINE=rust` resolver/launcher and sync `runCommand`/`runCommandJson` helpers (off by default).
- `capture.ts`, `inputs.ts`, `runtime-adapter.ts`: `captureGitRevisions`, `loadCliBundleInputs`/`warnAcceptedHistories`, and `readRuntimeConnectorResult`/`readRuntimeDeltaFromManifests`.
- `cache.ts`, `tree-sitter-loader.ts`, `wgsl-loader.ts`: `resolveCacheLayout`, wrapped v8 `.v8.gz` engine stores and pruning of stale `.json.gz`/`.json` stores, bundle and facts text caches, and parser loaders/keys.
- For a cold `facts --repo`, workers analyze snapshots while review assembly collects Rust facts; distinct sides run in parallel when ≥24 GiB is free (cgroup-aware), else base flushes and exits before head starts. The host assigns each write once and protects active entries.

## Entry points
- `package.json` `bin`: `archlens` → `main.ts`, `archlens-atlas` → `atlas.ts`; remaining bins map to their CLI files here.

## Must not import
- `tools/`, `typescript`. Analysis folders never import this folder.

## Commands
- `pnpm run build`, then `node --test tests/{atlas-cli,authoring-loop,authoring-loop-speed,connectors,diagram,flows,git-cli,picture-geometry-parity,pictures,quality,report-picture-contracts,report,review-tree,review,runtime-scenario,summaries-install,summaries,wgsl-compose}.test.cjs`
