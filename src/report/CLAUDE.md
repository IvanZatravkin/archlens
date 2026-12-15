# src/report
Parses `*.report.yaml` explanations, checks claims against captured code, and renders HTML/SVG/text reports.

## What lives here
- `model.ts`, `file.ts`, `hunks.ts`: `parseReportFile`, `ReportDocument`/`PROOF_LEVELS` schemas, `hunksBetween`.
- `engine-anchor.ts`, `anchor-select.ts`, `facts.ts`, `resolve.ts`, `check.ts`: `openReportEngine`, `selectLines`, `reportFacts`, `resolveReport`, `checkReport`.
- `call-check.ts`, `port-check.ts`, `port-types.ts`, `contract-proof.ts`, `ts-assignability.ts`: call/port checks (`checkReportContracts`), `PROOF_RANK`/`worstProof`, `checkTsAssignability`.
- `crates.ts`, `crate-picture.ts`, `frame.ts`, `frame-picture.ts`, `gpu-flow.ts`, `wgsl-compose.ts`: crates, `checkFrame`, `checkGpuFlow`, `createComposedWgslProvider`.
- `picture.ts`, `picture-route.ts`, `contract-svg.ts`, `time-picture.ts`, `html.ts`, `text.ts`, `report-footer.ts`: SVG/timing layout, `renderReportPages`, `renderReportText`, `summarizeReportProofs`.

## Entry points
- `src/cli/report.ts` (`archlens-report` bin) imports `engine-anchor`, `facts`, `file`, `html`, `model`, `resolve`, `text`; `scripts/build-report-fixture.cjs` calls `dist/report`.

## Must not import
- At any depth: viewer folders, `cli`, `server`, `tools/`, `typescript`, or anything that loads `fs`/`child_process` at runtime.

## Commands
- `pnpm run build`, then `node --test tests/report.test.cjs tests/report-claims.test.cjs tests/report-call-checking.test.cjs tests/report-contract-ports.test.cjs tests/report-ts-assignability.test.cjs tests/report-query-anchors.test.cjs tests/report-arrow-composition.test.cjs tests/report-disclosure.test.cjs tests/report-gpu-flow.test.cjs tests/report-picture-contracts.test.cjs tests/report-wiring-rules.test.cjs tests/frame.test.cjs tests/wgsl-compose.test.cjs tests/rust.test.cjs tests/single-revision.test.cjs tests/visual-tokens.test.cjs tests/authoring-loop.test.cjs tests/authoring-loop-speed.test.cjs`
