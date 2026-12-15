# src/visual-language
Single source of light/dark colour tokens, SVG dash arrays, and CSS variable blocks for ArchLens diagrams and viewers.

## What lives here
- `tokens.ts`: exports `light` and `dark` palettes (`ColourToken`), `dashes` (`inferred`, `authored`), `cssVariableName`, and `tokenCss`. Zero imports.

## Entry points
- `tokens.ts`: imported by `src/pictures/*` and `src/report/*`, and loaded at build time by `scripts/browser-build.cjs` (`tokenCss`).

## Must not import
- At any depth: viewer folders, `cli`, `server`, `tools/`, `typescript`, or anything that loads `fs`/`child_process` at runtime.

## Commands
- `pnpm run build`, then `node --test tests/visual-tokens.test.cjs tests/browser-build.test.cjs tests/pictures.test.cjs tests/quality.test.cjs tests/ruling-contracts.test.cjs`
