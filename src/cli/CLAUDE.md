# src/cli
CLI binaries, host input/runtime adapters, WGSL/Rust parser loaders, and persistent analysis/bundle caches.

## What lives here
- `main.ts`, `atlas.ts`: legacy review (`archlens`) and atlas (`archlens-atlas`) commands.
- `review.ts`, `report.ts`: folder-tree/report CLIs; share data-only JSON/YAML config. Capture reports inventoried/selected path counts; report checks warn once for excluded changed files. Review supports `--no-html`; both support `--timings`, report supports `--strict`.
- `serve.ts`, `summaries.ts`, `diagram.ts`, `pictures.ts`: server and summary CLIs, diagram CLI, and PNG renderer (`renderSvgToPng` via `@resvg/resvg-js`).
- `capture.ts`, `inputs.ts`, `runtime-adapter.ts`: `captureGitRevisions`, `loadCliBundleInputs`/`warnAcceptedHistories`, and `readRuntimeConnectorResult`/`readRuntimeDeltaFromManifests`.
- `cache.ts`, `tree-sitter-loader.ts`, `wgsl-loader.ts`: `resolveCacheLayout`, wrapped v6 gzipped `.json.gz` engine stores (prunes legacy `.json`), bundle cache, and parser loaders/keys.

## Entry points
- `package.json` `bin`: `archlens` → `main.ts`, `archlens-atlas` → `atlas.ts`; remaining bins map to their CLI files here.

## Must not import
- `tools/`, `typescript`. Analysis folders never import this folder.

## Commands
- `pnpm run build`, then `node --test tests/{atlas-cli,authoring-loop,authoring-loop-speed,connectors,diagram,flows,git-cli,picture-geometry-parity,pictures,quality,report-picture-contracts,report,review-tree,review,runtime-scenario,runtime,summaries-install,summaries,wgsl-compose}.test.cjs`
