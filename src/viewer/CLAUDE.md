# src/viewer
Legacy single-file browser viewer for `archlens` (`renderHtml` / `renderReportHtml('legacy', ...)`), with zero external imports.

## What lives here
- `app.js`: standalone IIFE reading embedded `#report-data` JSON, rendering module/file/symbol views, bounded LCS line diffs, review notes export/import, and `window.archlensDiagnostics`.
- `shell.html`, `style.css`: HTML shell (`#workspace`, `#graph-area`, review queue/export controls) and legacy dark-theme stylesheet (excluded from colour-token lint).

## Entry points
- `scripts/build-viewer.cjs` -> `scripts/browser-build.cjs`: bundles `app.js`, `shell.html`, `style.css`, and `tokenCss()` into `dist/viewer/`, embedded by `src/core/html-export.ts`.

## Must not import
- At any depth: Node built-ins, `tools/`, `typescript`. The browser build accepts no external package except `diff`.

## Commands
- `pnpm run build`, then `node --test tests/quality.test.cjs`
