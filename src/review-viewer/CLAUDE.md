# src/review-viewer
Browser viewer shell and detail panels for system-change reviews, navigation history, citations, authored diagrams, decision/execution flows, and lazy server hydration.

## What lives here
- `main.ts`, `app.ts`, `lazy.ts`, `navigation.ts`, `journal.ts`: startup (`openReview` -> dynamic `app.js`), same-origin lazy hydration (`/api/records`, `/api/source`, `/api/flow`), and bounded navigation history (`ReviewNavigation`, `Journal`).
- `project.ts`, `inspection.ts`, `symbol.ts`, `file-detail.ts`, `source.ts`, `citation.ts`: symbol/file views, side inspection drawer (`renderInspection`), source diff/snippets, and JSON citation export/reopen (`readCitation`, `requireIdentity`).
- `diagram.ts`, `decisions.ts`, `delta-flow.ts`, `flow-comparison.ts`, `execution.ts`, `runtime-delta.ts`, `signature.ts`, `small-edit.ts`: diagram cards, decision gates/flows, execution strips, runtime delta tables, signature deltas, and folded small-edit cards.
- `shell.html`, `style.css`: HTML shell (`#review-background`, `#workspace`, `#inspection`) and light/dark CSS compiled with `src/workspace-viewer/style.css`.

## Entry points
- `scripts/build-review.cjs` -> `scripts/browser-build.cjs`: bundles `main.ts` (+ `app.ts`), `shell.html`, `style.css`, `src/workspace-viewer/style.css`, and `tokenCss()` into `dist/review-viewer/`.
- `lazy.ts` (`ensureFlow`, `hasFlow`), `citation.ts` (`ReportIdentity`), `journal.ts` (`Journal`): imported by `src/workspace-viewer/` or tests.

## Must not import
- At any depth: Node built-ins, `tools/`, `typescript`. The browser build accepts no external package except `diff`.

## Commands
- `pnpm run build`, then `node --test tests/citation.test.cjs tests/navigation.test.cjs tests/runtime.test.cjs tests/server.test.cjs`
