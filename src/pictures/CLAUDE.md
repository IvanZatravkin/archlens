# src/pictures
Generates deterministic review pictures (raster PNG/Canvas, sidecars, text, and cards) for link-changes, quiet-changes, coverage, co-change, and runtime views.

## What lives here
- `model.ts`, `validate.ts`: `PictureViewId`, `PictureSidecar`, `CardBundle`, `ViewRegistryDescriptor`, and `validateViewRegistryDescriptor`.
- `facts.ts`: builds `LinkChangesFacts`, `QuietChangesFacts`, `CoverageFacts`, and `CoChangeFacts` (with `optimalLeafOrderCluster`).
- `render.ts`, `font.ts`, `LiberationSans-Regular.ttf`, `LiberationSans-LICENSE.txt`: `Canvas` renderer using bundled Liberation Sans metrics (`measureText`), `PICTURE_REGISTRY`, and `renderViewPicture`.
- `encode.ts`: `decidePictureMode`, `PICTURE_GATE_BYTES`, and text/card encoders for all picture views and runtime routes/deltas.
- `verify.ts`: checks PNG dimensions, text/mark sizes, callout caps, and sidecars (`verifyPictureSidecar`, `verifyLinkChanges`, `verifyQuietChanges`, `verifyCoverage`, `verifyCoChange`, `verifyRuntimeRoutes`, `verifyRuntimeDelta`).

## Entry points
- `src/cli/pictures-ts.ts` (behind the `pictures.ts` shim, `archlens-pictures` bin) imports `encode.ts`, `font.ts`, `model.ts`, `render.ts`, and `verify.ts`.

## Must not import
- At any depth: viewer folders, `cli`, `server`, `tools/`, `typescript`, or anything that loads `fs`/`child_process` at runtime.

## Commands
- `pnpm run build`, then `node --test tests/pictures.test.cjs tests/contracts.test.cjs tests/picture-geometry-parity.test.cjs tests/picture-link-evidence.test.cjs tests/third-party-notices.test.cjs tests/quality.test.cjs`
