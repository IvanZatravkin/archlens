# src
ArchLens modules: analysis, entry points, and viewers.

## Folder map
- `core`: capture, TS analysis, diff, ELK layout, legacy HTML export (`package.json` `main`)
- `atlas`: directory/module atlas projection and source diff
- `review`: review assembly, partitioning, queries, anchors, stored reviews
- `workspace`: folder projection, grid/spring layout, guide clustering, history, cache
- `connectors`: host adapters for git history, tests, coverage, traces, gates, diagrams
- `decision`: decision gate/operation extraction, evaluation, delta-flow comparison
- `diagram`: Mermaid and `.links.yaml` parsing, premise checks, code resolution
- `execution`: bounded points-to, worker/message delivery, execution-context extraction
- `pictures`: PNG/SVG picture facts, rendering, text/cards, sidecar verification
- `report`: YAML report parsing, anchor/call/port/frame/crate/TS checks, HTML/SVG/text output
- `runtime`: CPU/coverage profile joining, source-map resolution, runtime deltas
- `rust`: Cargo graph (`toml-eslint-parser`) and tree-sitter Rust module/`use` analysis
- `summaries`: per-folder summary facts and token-budgeted markdown encoding
- `visual-language`: light/dark colour tokens, dash arrays, CSS variables (`tokens.ts`)
- `cli`: `archlens` / `archlens-*` bins, cache, host wiring
- `server`: loopback HTTP server for lazy review views (`serveReview`)
- `atlas-viewer`, `review-viewer`, `workspace-viewer`, `viewer`: browser viewer bundles

## Data direction & rules
- Analysis (`atlas`, `connectors`, `core`, `review`, `workspace`, plus pure `decision`, `diagram`, `execution`, `pictures`, `report`, `runtime`, `rust`, `summaries`, `visual-language`) -> `cli`/`server` or viewers (`viewer`, `*-viewer`).
- Viewers never import Node built-ins; analysis never imports viewers, `cli`, `server`, `tools/`, or `typescript`.
- Tags: `@topic`/`@feature` in `.archlens/tags.yaml`, `skills/code-tags/SKILL.md`.
- Commands: `pnpm run build`, then `node --test tests/<name>.test.cjs`
