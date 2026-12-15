# ArchLens authoring loop example

This worked example builds from [skills/archlens-report/template.report.yaml](../../skills/archlens-report/template.report.yaml) on the synthetic audio-worker fixture in [fixture/](fixture/) (matching [tests/fixtures/report-template.cjs](../../tests/fixtures/report-template.cjs)):

1. Capture the review from the audio-worker fixture (`before` -> `after`):
   ```sh
   node dist/cli/review.js \
     --base-dir examples/authoring-loop/fixture/before \
     --head-dir examples/authoring-loop/fixture/after \
     --config examples/authoring-loop/fixture/archlens.config.json \
     --out out/authoring-review
   node dist/cli/report.js facts --review out/authoring-review
   ```
2. Check the draft [report.bad.yaml](report.bad.yaml), where `after/arrow feed` misstates the worker channel as `kind: message` instead of `transfer`:
   ```sh
   node dist/cli/report.js check --report examples/authoring-loop/report.bad.yaml --review out/authoring-review
   ```
   `archlens-report check` exits `1` and fails on the mismatched worker channel ([report-check-error.txt](report-check-error.txt)); changing any line/quote anchor likewise fails check. Because [fixture/](fixture/) has no `tsconfig.json`, `check` emits `WARN` (`not checked`) for the TypeScript `call` arrows and unbacked `gpu` arrows while leaving `after/arrow unchecked_call` passing its anchor/marker check.
3. Fix the channel to `kind: transfer` in the editable [report.yaml](report.yaml) (keeping `unchecked_call` honestly labelled `not checked yet`), re-check (`exit 0`), and render HTML and agent text:
   ```sh
   node dist/cli/report.js check --report examples/authoring-loop/report.yaml --review out/authoring-review
   node dist/cli/report.js render --report examples/authoring-loop/report.yaml \
     --review out/authoring-review --out out/authoring-html
   ```
4. Check a linked Mermaid diagram on [the bundled demo](../demo): place [diagram.bad.md](diagram.bad.md) at `docs/architecture.md` in a copy of `examples/demo/after` with `--links examples/authoring-loop/diagram.links.yaml`, then run `archlens-diagram`:
   ```sh
   node dist/cli/diagram.js --report out/diagram-bad --diagram diagram
   ```
   `archlens-diagram` flags the unsupported extra edge `UI->Worker uses? (0)` in `- **No captured edge**` ([diagram-check-output.txt](diagram-check-output.txt)); removing `UI --> Worker` in [diagram.md](diagram.md) yields `- **Backed (8/8)**`.

Qualified end-to-end through the CLIs by [tests/authoring-loop.test.cjs](../../tests/authoring-loop.test.cjs).
