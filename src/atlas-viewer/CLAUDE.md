# src/atlas-viewer
Browser UI bundle for the standalone code atlas, plus shared DOM helpers and worker-backed ELK layout reused by the review and workspace viewers.

## What lives here
- `app.ts`, `state.ts`, `session.ts`: atlas UI controller, history/filter state (`AtlasState`), and session JSON import/export (`exportSession`, `importSession`).
- `map.ts`, `camera.ts`, `layout.ts`: SVG map renderer (`AtlasMap`), pure viewport/fit math (`fitCamera`, `rectUnion`, `MAP_INSETS`), and worker-based ELK runner (`LayoutService`).
- `dom.ts`, `inspector.ts`, `declaration.ts`: DOM builders (`element`, `button`, `badge`, `sourceView`, `declarationView`), relationship inspector (`renderInspector`, `relationRow`), and declaration diff panel (`renderDeclarationChange`).
- `shell.html`, `style.css`: HTML workspace shell (`#workspace`, `#atlas-map`, `#inspector`, `#coverage-dialog`) and legacy dark-theme stylesheet (excluded from colour-token lint).

## Entry points
- `scripts/build-atlas.cjs` -> `scripts/browser-build.cjs`: bundles `app.ts`, `shell.html`, `style.css`, and `tokenCss()` into `dist/atlas-viewer/`.
- `dom.ts` and `layout.ts` (`LayoutService`): imported by `src/review-viewer/` and `src/workspace-viewer/`.

## Must not import
- At any depth: Node built-ins, `tools/`, `typescript`. The browser build accepts no external package except `diff`.

## Commands
- `pnpm run build`, then `node --test tests/atlas.test.cjs tests/ui-model.test.cjs tests/quality.test.cjs tests/runtime.test.cjs`
