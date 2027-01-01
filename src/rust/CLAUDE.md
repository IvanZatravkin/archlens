# src/rust
Projects captured Cargo/Rust text into crate, module, dependency, and `use` facts without running Cargo or target code.

## What lives here
- `model.ts`: `RustCrate`, `RustModule`, `RustUseEdge`, `RustGraphData`, `RustAnchor`, and edge/use identity helpers.
- `cargo.ts`: `buildRustSide` passes captured files, inventory, and parser to `collectRustCrateTree` from `arch-engine/rust`, then maps crates, dependencies, modules, uses, and neutral limits into ArchLens models. The collector covers all captured workspaces and standalone crates, resolves literal `#[path]`, and uses root-relative compound IDs on package-name collisions. `buildRustGraph` reuses a single side for identical captured revisions; `buildRustGraphInWorker` runs it in `graph-worker.ts` so its heap and WASM memory are freed on exit.
- `modules.ts`: `getRustParser` loads the shared Rust grammar; `diffModulesAndUses` compares captured module and `use` facts.

## Entry points
- `buildRustGraphInWorker` in `cargo.ts`: called by `src/review/assemble.ts`; `buildRustGraph` runs in-process (and inside `graph-worker.ts`); `buildRustSide` is the per-revision adapter.
- `getRustParser` in `modules.ts`: called by `cargo.ts` and `src/cli/report-ts.ts`; `diffModulesAndUses` is called by `cargo.ts`.
- `model.ts`: imported by `src/report/`, `src/review/`, `src/workspace/`, `src/workspace-viewer/`.

## Must not import
- At any depth: viewer folders, `cli`, `server`, `tools/`, `typescript`, or anything that loads `fs`/`child_process` at runtime.

## Commands
- `pnpm run build`, then `node --test tests/rust.test.cjs tests/workspace.test.cjs tests/report-call-checking.test.cjs tests/report-contract-ports.test.cjs tests/report-query-anchors.test.cjs tests/authoring-loop-speed.test.cjs`
