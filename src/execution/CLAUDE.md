# src/execution
Performs bounded, monotone TypeScript points-to and worker/message-delivery analysis over captured snapshots.

## What lives here
- `model.ts`, `config.ts`, `identity.ts`, `html.ts`: execution schemas/config, rename-aware `canonicalizeExecution`, and inert module-script scanning. Opt-in `execution.callbackPresets: ["react"]` adds `useEffect`, `useLayoutEffect`, `useCallback`, `useMemo`, and JSX DOM `on*` handler reachability.
- `compiler-index.ts`, `extract.ts`, `extension.ts`, `walk-statements.ts`: indexes procedures/imports (`createCompilerIndex`), walks normal control flow, and provides `extractExecution` and `executionEngineExtension`.
- `value-state.ts`, `propagation.ts`, `evaluate-expression.ts`, `evaluate-call.ts`, `evaluate-construction.ts`: tracks `ValueState` lattices, call/constructor targets, and reachability propagation.
- `message-state.ts`, `message-delivery.ts`, `queries.ts`: models `Endpoint`/`Send` message passing (`deliverMessages`) and query helpers (`procedureIds`, `memberships`, `runtimeDeltas`).

## Entry points
- `executionEngineExtension` in `extension.ts`, `extractExecution` in `extract.ts`, `validateExecutionConfig` in `config.ts`: called by `src/core/*`.
- `canonicalizeExecution` in `identity.ts`: called by `src/review/build.ts`.
- `queries.ts`: `runtimeDeltas` is called by `src/review/change-flows.ts` and `src/review-viewer/`; `changedPlacements` by `src/report/facts.ts` and `src/review-viewer/`.

## Must not import
- At any depth: viewer folders, `cli`, `server`, `tools/`, `typescript`, or anything that loads `fs`/`child_process` at runtime.

## Commands
- `pnpm run build`, then `node --test tests/execution.test.cjs tests/compiler.test.cjs tests/project-delta.test.cjs tests/u10-execution-extension.test.cjs tests/u10-execution-values.test.cjs tests/u10-execution-messages.test.cjs tests/u10-execution-propagation.test.cjs`
