# src/decision
Extracts, evaluates, and compares branch gates and operations as a bounded, inert expression IR.

## What lives here
- `model.ts`: inert `Expression`, `Gate`, `Operation`, `FlowFunction`, `DecisionData`, and `Evaluation` schemas.
- `compiler-expressions.ts`, `compiler-guards.ts`, `compiler-operations.ts`, `extract.ts`, `extension.ts`: reads AST expressions, guards (`MAX_DECISION_GATES`), and operations (`MAX_DECISION_OPERATIONS`), runs `extractDecisions`, and hooks into `arch-engine` via `decisionExtension`.
- `evaluate.ts`: binds calls (`bindCall`, `callCases`) and evaluates gates (`evaluate`, `evaluateGate`) without executing target code.
- `compare.ts`, `delta-flow.ts`, `presentation.ts`: computes `inputDeltas`/`gateDeltas`/`operationDeltas`, revision-aware `deltaFlow`, and `flowComparison`.

## Entry points
- `decisionExtension` in `extension.ts`: registered by `src/core/analyze.ts`.
- `inputDeltas`, `gateDeltas`, `operationDeltas` in `compare.ts`: called by `src/pictures/facts.ts`, `src/review/change-view.ts`, `src/review-viewer/`.
- `evaluate.ts`: `bindCall` is called by `src/review/change-flows.ts` and `src/review-viewer/`; `evaluate`, `evaluateGate` by `src/review-viewer/`.
- `deltaFlow` in `delta-flow.ts` and `flowComparison`, `contractDeltas` in `presentation.ts`: called by `src/review-viewer/*`.

## Must not import
- At any depth: viewer folders, `cli`, `server`, `tools/`, `typescript`, or anything that loads `fs`/`child_process` at runtime.

## Commands
- `pnpm run build`, then `node --test tests/decision.test.cjs tests/compiler.test.cjs tests/presentation.test.cjs tests/project-delta.test.cjs tests/small-edit.test.cjs tests/u10-decision-extension.test.cjs tests/u10-decision-guards.test.cjs`
