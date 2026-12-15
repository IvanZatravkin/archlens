# src/connectors
Inert-file host readers, validators, and parsers for git history, tests, coverage, runtime profiles, traces, gates, GPU frames, and authored diagrams/flows.

## What lives here
- `model.ts`, `validate.ts`, `checks.ts`, `registry.ts`: `ConnectorResult`/`ConnectorChecks` schemas, strict validators, SHA-256/revision/size checks, and `CONNECTORS`/`parseManifest`.
- `host.ts`: Node `fs` host (`readFileCapped`, `loadInputsFromManifest`, `loadRuntimeFromManifestFile`, `readLocalLinksConnectors`, `readLocalFlowsFile`).
- `git-history.ts`, `test-results.ts`, `istanbul-coverage.ts`: git log/numstat (`readHistory`, `readGitHistoryConnector`), test results (`parseTestResults`), and coverage (`parseIstanbulCoverage`).
- `runtime.ts`, `trace-spans.ts`, `gates.ts`, `gpu-frame.ts`: CPU/V8/source-map bundles (`parseRuntimeInputs`), trace events (`parseTraceSpans`), `parseGates`, and `parseGpuFrame`.
- `authored-diagrams.ts`, `flows.ts`: `.links.yaml` (`parseAuthoredDiagram`) and `.flows.yaml` (`parseAuthoredFlows`) parsers.

## Entry points
- `host.ts`: `loadInputsFromManifest`, `readFileCapped`, `readLocalLinksConnectors`, `readLocalFlowsFile` are called by `src/cli/`.
- `model.ts` types and constants: imported by `src/core/`, `src/pictures/`, `src/report/`, `src/review/`, `src/runtime/`, `src/cli/`.
- `checks.ts`: used by `src/cli/` and `src/runtime/join.ts`.

## Must not import
- At any depth: viewer folders, `cli`, `server`, `tools/`, `typescript`. May read files (`host.ts`).

## Commands
- `pnpm run build`, then `node --test tests/connectors.test.cjs tests/contracts.test.cjs tests/change-view.test.cjs tests/flows.test.cjs tests/frame.test.cjs tests/history.test.cjs tests/pictures.test.cjs tests/report.test.cjs tests/review.test.cjs tests/runtime-scenario.test.cjs tests/runtime.test.cjs`
