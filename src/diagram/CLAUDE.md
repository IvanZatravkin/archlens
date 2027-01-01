# src/diagram
Parses authored Mermaid diagrams and `.links.yaml` sidecars, then resolves box and arrow claims against captured code.

## What lives here
- `model.ts`, `config.ts`: `MermaidBlock`, `LinksFile`, `ResolvedDiagram`, `WorkerCopyPremise`, and `validateDiagramConfig`.
- `mermaid.ts`: extracts fenced Mermaid blocks, boxes, arrows, and `not-read` annotations (`readMermaid`).
- `links.ts`: parses `.links.yaml` claim files with `yaml` (`readLinks`).
- `resolve.ts`: resolves box paths/procedures, verifies arrow claims against module/execution edges, and tracks `OmittedLink` and worker-copy premises (`resolveDiagrams`).
- `encode.ts`: formats resolved diagrams for agent-facing output (`DiagramEncoder`, `compactText`).

## Entry points
- `resolveDiagrams` in `resolve.ts`: called by `src/review/build.ts`.
- `readLinks` in `links.ts`: called by `src/connectors/authored-diagrams.ts`.
- `compactText` in `encode.ts`: called by `src/cli/diagram-ts.ts`.
- `validateDiagramConfig` in `config.ts`: called by `src/core/config.ts`.
- `model.ts` types: imported by `src/cli/`, `src/connectors/`, `src/core/`, `src/report/`, `src/review/`.

## Must not import
- At any depth: viewer folders, `cli`, `server`, `tools/`, `typescript`, or anything that loads `fs`/`child_process` at runtime.

## Commands
- `pnpm run build`, then `node --test tests/diagram.test.cjs tests/quality.test.cjs`
