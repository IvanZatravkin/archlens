# src/workspace
Workspace hierarchy index, visible-cut projection, grid/spring layout, guide clustering, git co-change history, and analysis cache.

## What lives here
- `index.ts`, `model.ts`, `folders.ts`: `WorkspaceIndex`, `initialWorkspaceState`, hierarchy/filter/view types, and rename-aware `folderOf`.
- `projection.ts`, `grid.ts`, `spring.ts`: cut projection (`projectWorkspace`, `projectionConservation`, `revealEntity`, `workspaceElkInput`), dependency matrix grid (`metricValue`, `deltaText`), and deterministic spring/orthogonal routing (`springLayout`, `placeWireLabel`).
- `guide.ts`, `review-images.ts`, `rust.ts`: review entry points and topology (`buildGuide`, `structureLinks`, `structureTopology`, `structuralAreas`), `reviewImagePlan`, and `rustWorkspaceEdges`.
- `history.ts`, `partner-text.ts`, `cache.ts`: `chainRenames`, hypergeometric `changePartners`, `compactPartnerText`, and Node `fs`/`zlib` `analysisCache`.

## Entry points
- `WorkspaceIndex` (`index.ts`), `projectWorkspace` (`projection.ts`), `buildGuide` (`guide.ts`): called by `src/review-viewer/` or `src/workspace-viewer/`.
- `analysisCache` (`cache.ts`): called by `src/cli/`. `folderOf` (`folders.ts`): by `src/cli/`, `src/pictures/`, `src/review/`, `src/runtime/`, `src/summaries/`, `src/workspace-viewer/`.

## Must not import
- At any depth: viewer folders, `cli`, `server`, `tools/`, `typescript`. May read files (`cache.ts`).

## Commands
- `pnpm run build`, then `node --test tests/workspace.test.cjs tests/workspace-grid.test.cjs tests/cluster-guide.test.cjs tests/history.test.cjs tests/review-images.test.cjs tests/citation.test.cjs tests/compiler.test.cjs tests/runtime.test.cjs tests/server.test.cjs tests/u10-cache.test.cjs`
