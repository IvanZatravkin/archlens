# src/server
Read-only loopback HTTP server for lazy hydration of partitioned review views, source text, and per-declaration decision flows.

## What lives here
- `review.ts`: `serveReview` (binds `127.0.0.1` with `GET`/`HEAD` only, `Host`/`Origin`/digest/fingerprint validation; serves HTML at `/`, `/api/source`, streaming NDJSON `/api/records`, and `/api/flow`), plus `slimReport` and `flowSlice`.

## Entry points
- `serveReview` in `review.ts`: called by `src/cli/serve-ts.ts` (behind the `serve.ts` shim, `archlens-serve` bin).
- `slimReport`, `flowSlice` in `review.ts`: tested directly and used by `serveReview`.

## Must not import
- `tools/`, `typescript`. Analysis folders never import this folder.

## Commands
- `pnpm run build`, then `node --test tests/server.test.cjs tests/change-view.test.cjs tests/flows.test.cjs`
