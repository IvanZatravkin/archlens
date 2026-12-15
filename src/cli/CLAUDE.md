# src/cli
CLI binaries (`archlens` and `archlens-*`), host input/runtime adapters, WGSL/Rust parser loaders, and persistent analysis/bundle cache.

## What lives here
- `main.ts`, `atlas.ts`: legacy review (`archlens`) and atlas (`archlens-atlas`) commands.
- `review.ts`, `serve.ts`, `summaries.ts`: folder-tree review generator (`archlens-review`), local server (`archlens-serve`), and summary CLI (`archlens-summaries`).
- `report.ts`, `diagram.ts`, `pictures.ts`: report check/render (`archlens-report`, `executeReportCheckAndRender`), diagram CLI (`archlens-diagram`), and PNG renderer (`archlens-pictures`, `renderSvgToPng` via `@resvg/resvg-js`).
- `capture.ts`, `inputs.ts`, `runtime-adapter.ts`: `captureGitRevisions`, `loadCliBundleInputs`/`warnAcceptedHistories`, and `readRuntimeConnectorResult`/`readRuntimeDeltaFromManifests`.
- `cache.ts`, `wgsl-loader.ts`: `resolveCacheLayout`, `openWrappedStoreCache`, `readCachedBundle`, `writeCachedBundle`, and `getWgslParser`/`getRustParserKey`.

## Entry points
- `package.json` `bin`: `archlens` (`main.ts`), `archlens-atlas` (`atlas.ts`), `archlens-review` (`review.ts`), `archlens-report` (`report.ts`), `archlens-diagram` (`diagram.ts`), `archlens-pictures` (`pictures.ts`), `archlens-serve` (`serve.ts`), `archlens-summaries` (`summaries.ts`).

## Must not import
- `tools/`, `typescript`. Analysis folders never import this folder.

## Commands
- `pnpm run build`, then `node --test tests/atlas-cli.test.cjs tests/authoring-loop.test.cjs tests/authoring-loop-speed.test.cjs tests/connectors.test.cjs tests/diagram.test.cjs tests/flows.test.cjs tests/git-cli.test.cjs tests/picture-geometry-parity.test.cjs tests/pictures.test.cjs tests/quality.test.cjs tests/report-picture-contracts.test.cjs tests/report.test.cjs tests/review-tree.test.cjs tests/review.test.cjs tests/runtime-scenario.test.cjs tests/runtime.test.cjs tests/summaries-install.test.cjs tests/summaries.test.cjs tests/wgsl-compose.test.cjs`
