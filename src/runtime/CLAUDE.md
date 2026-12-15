# src/runtime
Resolves captured CPU profiles and V8 coverage via source maps into folder/route runtime facts and base-vs-head runtime deltas.

## What lives here
- `model.ts`, `validate.ts`: `RuntimeFacts`, `RuntimeDeltaFacts`, CPU profile / V8 coverage / source-map schemas, and `validateRuntimeFacts` / `validateRuntimeDeltaFacts`.
- `facts.ts`: `analyzeRuntimeProfile`, `resolveOriginalSource`, `matchScriptUrl`, and `buildRuntimeGraphContext`.
- `delta.ts`: compares normalized scenario commands (`buildRuntimeDelta`, `compareScenarioCommands`, `MEASURED_NOISE_THRESHOLD`).
- `join.ts`: converts connector outputs (`runtimeFactsFromConnectorResult`, `buildRuntimeDeltaFromConnectorResults`) and attaches runtime data (`attachRuntime`, `inferAncestryFromReport`).

## Entry points
- `buildRuntimeDelta` in `delta.ts`: called by `src/cli/runtime-adapter.ts` and `join.ts`.
- `analyzeRuntimeProfile` in `facts.ts`: called by `join.ts`.
- `runtimeFactsFromConnectorResult`, `attachRuntime` in `join.ts`: called by `src/cli/*` and `src/review/*`.
- `model.ts`: imported by `src/cli/*`, `src/pictures/*`, `src/review-viewer/*`, `src/workspace-viewer/*`.

## Must not import
- At any depth: viewer folders, `cli`, `server`, `tools/`, `typescript`, or anything that loads `fs`/`child_process` at runtime.

## Commands
- `pnpm run build`, then `node --test tests/runtime.test.cjs tests/runtime-scenario.test.cjs tests/contracts.test.cjs tests/report.test.cjs`
