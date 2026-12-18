# src/core
Captures Git/directory snapshots, runs arch-engine TypeScript analysis, diffs revisions, lays out graphs, and exports legacy HTML.

## What lives here
- `index.ts`, `analyze.ts`, `diff.ts`, `model.ts`: public core API (`analyze`, `compare`) and versioned `Snapshot`/`Analysis`/`Review`/`Report` schemas.
- `snapshots.ts`, `cache-identity.ts`, `config.ts`, `validate.ts`, `util.ts`: Git/directory capture, data-only JSON/YAML config, primitive validation, path globs and hashing. `include` selects paths; Cargo/package/TS/workspace configs bypass it, but `exclude` always applies. `channels[]` declares literal call-key patterns only.
- `engine-context.ts`, `engine-contract.ts`, `engine-snapshot.ts`: opens `arch-engine` TS projects over captured snapshots (`openReviewEngine`, `storedReviewSnapshot`, `resolveSnapshotTsconfig`).
- `project-declarations.ts`, `project-modules.ts`, `project-relations.ts`, `cycles.ts`: declaration/module/relation projections and Tarjan SCC `cycles`.
- `layout.ts`, `layout-worker.ts`, `report.ts`, `html-export.ts`: worker-backed `layoutReview` (`elkjs/lib/elk.bundled.js`), `renderHtml`, `markdownReport`, `renderReportHtml`.

## Entry points
- `package.json` `main` -> `dist/core/index.js` (`src/core/index.ts`): imported by `src/cli/main.ts`, `src/cli/atlas.ts` and several `scripts/*`.
- Other `src` folders import files such as `model`, `util`, `validate`, `snapshots` directly.

## Must not import
- At any depth: viewer folders, `cli`, `server`, `tools/`, `typescript`. May read files (`snapshots.ts`, `cache-identity.ts`, `engine-contract.ts`, `html-export.ts`).

## Commands
- `pnpm run build`, then `node --test tests/core*.test.cjs tests/legacy-layout-evidence.test.cjs tests/quality.test.cjs tests/u10-capture.test.cjs tests/u10-{projection,module-projection,relation-projection,cache}.test.cjs tests/import-classification.test.cjs tests/release-integrity.test.cjs`
