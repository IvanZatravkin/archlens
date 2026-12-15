# src/workspace-viewer
Browser components for the coordinated workspace inside `review-viewer`: hierarchy map, dependency matrix, change view, structural comparison, co-change, review images, and runtime flows.

## What lives here
- `workspace.ts`, `map.ts`, `matrix.ts`, `structure-map.ts`, `treemap.ts`, `format.ts`: workspace coordinator (`hierarchyWorkspace`), ELK `hierarchyMap`, `dependencyMatrix`, `structureMap`, runtime minimap (`buildMinimapTree`), and metric formatting.
- `change-view.ts`, `comparison.ts`, `co-change.ts`, `review-images.ts`, `runtime-flow.ts`: change view (`changeView`), `structuralComparison`, `coChangeList`, `reviewImages`, and `runtimeFlowView` (table/flow/minimap).
- `style.css`: workspace/change-view/runtime CSS appended into `dist/review-viewer/style.css` by `scripts/build-review.cjs` (checked by stylelint colour-token rules).

## Entry points
- `hierarchyWorkspace` in `workspace.ts`: imported by `src/review-viewer/app.ts`; `style.css` bundled by `scripts/build-review.cjs`.
- `cargoCratesRoot`/`sharedDirectoryPrefix` (`map.ts`), `buildMinimapTree` (`treemap.ts`), `runtimeFlowView` (`runtime-flow.ts`): tested directly.

## Must not import
- At any depth: Node built-ins, `tools/`, `typescript`. The browser build accepts no external package except `diff`.

## Commands
- `pnpm run build`, then `node --test tests/workspace.test.cjs tests/runtime.test.cjs tests/quality.test.cjs`
