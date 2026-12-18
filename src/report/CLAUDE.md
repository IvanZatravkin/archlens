# src/report

Checks `*.report.yaml` claims against captured code and renders HTML/SVG/text. Arrow kinds include `call`, `return`, `message`, `transfer`, `gpu`, `render`, and `channel`. TSX/JSX renders use TypeScript facts; worker messages use `mN`; Rust and Python call arrows use scope-resolved syntactic relations from `arch-engine`; WGSL uses Naga IR, and Go/Ruby name-only call matches stay `not checked`. Declared channel patterns remain `not checked`; `--strict` makes not-checked/authored arrows unknown.

## What lives here

- `model.ts`, `file.ts`, `hunks.ts`: `ReportDocument`/proof schemas, parsing, and diff hunks.
- `engine-anchor.ts`, `engine-symbol.ts`, `anchor-select.ts`, `facts.ts`, `resolve.ts`, `check.ts`: engine access, symbol presence, anchor selection, facts, resolution, and `checkReport`.
- `call-check.ts`, `channel-check.ts`, `port-check.ts`, `port-types.ts`, `contract-proof.ts`, `ts-assignability.ts`: call/render/channel and port evidence, proof ordering, and type assignability.
- `crates.ts`, `crate-picture.ts`, `frame.ts`, `frame-picture.ts`, `gpu-flow.ts`, `wgsl-compose.ts`: crate, frame, GPU-flow, and composed-WGSL checks.
- `picture.ts`, `picture-route.ts`, `contract-svg.ts`, `time-picture.ts`, `html.ts`, `text.ts`, `report-footer.ts`: SVG/timing layout and HTML/text rendering.

## Entry points

- `src/cli/report.ts` (`archlens-report` bin) imports `engine-anchor`, `facts`, `file`, `html`, `model`, `resolve`, `text`; `scripts/build-report-fixture.cjs` calls `dist/report`.

## Must not import

- At any depth: viewer folders, `cli`, `server`, `tools/`, `typescript`, or anything that loads `fs`/`child_process` at runtime.

## Commands

- `pnpm run build`, then `node --test tests/report*.test.cjs tests/frame.test.cjs tests/wgsl-compose.test.cjs tests/rust.test.cjs tests/single-revision.test.cjs tests/visual-tokens.test.cjs tests/authoring-loop*.test.cjs`
