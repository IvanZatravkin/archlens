# src/review
Assembles multi-view code reviews, partitions/stores folder-tree reports, projects change views/flows, and resolves anchors and snapshot inputs.

## What lives here
- `model.ts`, `build.ts`, `assemble.ts`: `ReviewViewsData`, `buildViews`/`snapshotFromText`, and `assembleReviewBundle`/`attachMeasuredInputs` combining TS, Rust, runtime, diagram, and history facts.
- `snapshot.ts`, `stored.ts`, `tree.ts`: `readReviewGit`/`readReviewDirectory`, NDJSON/HTML storage (`writeReviewReport`, `readReviewReport`, `writeReviewHtml`), and `partitionReview`/`reviewComposer`.
- `queries.ts`, `project.ts`, `metadata.ts`, `anchors.ts`: module/usage queries, selection projections, config/JSON/markdown helpers, and anchor parsing/resolution.
- `change-view.ts`, `change-flows.ts`, `small-edit.ts`, `patch.ts`, `orthogonal.ts`, `report.ts`: change-view/flow projections, `smallEdits`, `parsePatch`, `routeRectangles`, and `renderReviewViews`.

## Entry points
- `src/cli/` calls `assembleReviewBundle` (`assemble.ts`), `writeReviewReport`/`readReviewReport` (`stored.ts`), `readReviewGit`/`readReviewDirectory` (`snapshot.ts`).
- `src/server/review.ts` calls `renderReviewViews` (`report.ts`) and `partitionReview` (`tree.ts`).

## Must not import
- At any depth: viewer folders, `cli`, `server`, `tools/`, `typescript`. May read files (`snapshot.ts`, `stored.ts`, `report.ts` via `src/core/html-export.ts`). `assemble.ts`, `build.ts`, `anchors.ts` load no `fs`/`child_process`.

## Commands
- `pnpm run build`, then `node --test tests/review.test.cjs tests/review-tree.test.cjs tests/authoring-loop.test.cjs tests/change-view.test.cjs tests/citation.test.cjs tests/flows.test.cjs tests/frame.test.cjs tests/git-cli.test.cjs tests/history.test.cjs tests/patch-evidence.test.cjs tests/report.test.cjs tests/runtime.test.cjs tests/server.test.cjs tests/small-edit.test.cjs tests/workspace.test.cjs`
