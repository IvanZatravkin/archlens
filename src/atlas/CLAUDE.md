# src/atlas
Full-index atlas data model, hierarchy/budget projection, changed-declaration queries, line diffing, and self-contained atlas HTML export.

## What lives here
- `index.ts`, `model.ts`: `AtlasIndex`, `ROOT`/`EXTERNAL`/`directoryId` constants, `existsIn`, `sites`, `sideEdge`, `occurrences`, `isChanged`, and `AtlasData`/`Entity`/`Projection`/`LayoutResult` types.
- `projection.ts`: budgeted semantic projection (`project`) plus ELK graph serialization (`elkInput`) and `flattenLayout`.
- `changes.ts`, `source-diff.ts`: changed-declaration queries (`changedDeclarations`, `isCallable`) and Myers line diffing via `diff` (`declarationSource`, `diffLines`).
- `report.ts`: builds `AtlasData` (`atlasData`) and exports standalone atlas HTML via `src/core/html-export.ts` (`renderAtlasHtml`).

## Entry points
- `AtlasIndex` and edge helpers in `index.ts`: imported by `src/atlas-viewer/`.
- `atlasData`, `renderAtlasHtml` in `report.ts`: called by `src/cli/atlas.ts`.
- `project`, `elkInput`, `flattenLayout` in `projection.ts`: called by `src/atlas-viewer/`.
- `diffLines` in `source-diff.ts`: called by `src/atlas-viewer/`, `src/review-viewer/`, `src/review/change-view.ts`, `src/report/hunks.ts`.

## Must not import
- At any depth: viewer folders, `cli`, `server`, `tools/`, `typescript`. May read files (`report.ts` embeds viewer bundles via `src/core/html-export.ts`).

## Commands
- `pnpm run build`, then `node --test tests/atlas.test.cjs tests/ui-model.test.cjs tests/workspace.test.cjs`
