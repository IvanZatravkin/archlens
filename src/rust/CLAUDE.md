# src/rust
Parses Cargo workspaces and Rust source modules/use-trees without invoking `cargo` or executing target code.

## What lives here
- `model.ts`: `RustCrate`, `RustModule`, `RustUseEdge`, `RustGraphData`, `RustAnchor`, `rustEdgeKey`, and `rustUseKey`.
- `cargo.ts`: parses `Cargo.toml` / `Cargo.lock` with `toml-eslint-parser` into crate dependency graphs (`buildRustSide`, `buildRustGraph`).
- `modules.ts`: parses Rust files via `web-tree-sitter`, loading the Rust grammar WASM bundled in `arch-engine` (`rustParserWasmPath` from `arch-engine/rust`), into modules, `use` edges, and diffs (`getRustParser`, `buildCrateModules`, `diffModulesAndUses`).

## Entry points
- `buildRustGraph` in `cargo.ts`: called by `src/review/assemble.ts`.
- `getRustParser` in `modules.ts`: called by `src/cli/report.ts`; `buildCrateModules` and `diffModulesAndUses` by `cargo.ts`.
- `model.ts`: imported by `src/report/`, `src/review/`, `src/workspace/`, `src/workspace-viewer/`.

## Must not import
- At any depth: viewer folders, `cli`, `server`, `tools/`, `typescript`, or anything that loads `fs`/`child_process` at runtime.

## Commands
- `pnpm run build`, then `node --test tests/rust.test.cjs tests/workspace.test.cjs tests/report-call-checking.test.cjs tests/report-contract-ports.test.cjs tests/report-query-anchors.test.cjs tests/authoring-loop-speed.test.cjs`
