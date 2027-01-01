# src/summaries
Extracts per-folder codebase facts from analyses or reviews and encodes token-budgeted markdown summary trees.

## What lives here
- `model.ts`: `SUMMARIES_SCHEMA_VERSION`, `SummariesFacts`, `SummariesBundle`, `SummariesManifest`, and default layout/token constants (`DEFAULT_SUMMARY_MAX_TOKENS`, `TREE_SUMMARY_FILENAME`).
- `facts.ts`: builds `SummariesFacts` via `fromAnalysis`, `fromReview`, and `buildSummariesFacts`, filtering test/excluded paths (`isExcludedSectionPath`).
- `encode.ts`: renders `SummariesBundle` (`encodeSummaries`), partitions deep trees (`sectionFileFor`), and measures `utf8Bytes` / `approxTokens`.

## Entry points
- `src/cli/summaries-ts.ts` (behind the `summaries.ts` shim, `archlens-summaries` bin) calls `fromAnalysis`, `fromReview`, `buildSummariesFacts`, `encodeSummaries`, and constants from `model.ts`.

## Must not import
- At any depth: viewer folders, `cli`, `server`, `tools/`, `typescript`, or anything that loads `fs`/`child_process` at runtime.

## Commands
- `pnpm run build`, then `node --test tests/summaries.test.cjs`
