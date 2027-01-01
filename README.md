# ArchLens

**Agents use ArchLens to write explanations of a project or a change that are tied to the code and checked against it, so people and agents can judge it; automatic diffs are one input, not the product.** An agent writes a report or diagram anchored in code, using code queries rather than greps. ArchLens checks anchors, change markers, worker messages, and module ports/types against TS exports, syntactic Rust/Python calls, and Naga WGSL IR. TS/JS call and return arrows and TSX/JSX component `render` arrows use compiler evidence; Rust and Python call arrows use syntactic relations from `arch-engine`, while port signatures and host bindings are syntactic. Declared `channel` arrows only corroborate matching literal keys at configured send/receive calls; even a match remains `not checked`, never a verified proof or worker `message`/`transfer` evidence. Port wires show type mappings but need flow evidence: a Rust host binding plus matching `frame:` resource for `gpu`, checked call anchors, a verified TypeScript return receipt, or worker `mN` for `message`/`transfer`. Unresolvable arrows stay `not checked`, and captions remain free text. A person reviews the result. Agents get text; humans get interactive views. The automatic two-commit comparison is one evidence input, not the headline.

Nothing is uploaded, and your target code is never executed.

## Install

Run ArchLens from a checkout (see the next section). You need Node 22.20 or newer; it is not on the npm registry.

The Rust program is optional and built from source, on Linux x64 with the toolchain named in `rust-toolchain.toml`. `import { query, run, rule }` from `clients/query/index.mjs` and `archlens-query` need it; the six existing commands stay TypeScript unless `ARCHLENS_ENGINE=rust` is set.

```sh
pnpm install --frozen-lockfile && pnpm run build
CARGO_TARGET_DIR="$PWD/target" node scripts/build-rust.cjs
node dist/cli/query.js --help
ARCHLENS_ENGINE=rust node dist/cli/report.js --help
```

## Try the authoring loop

To run the examples from a checkout, you also need Git and pnpm 12.

```sh
git clone https://github.com/IvanZatravkin/archlens arch-lens && cd arch-lens
pnpm install --frozen-lockfile
pnpm run workspace:demo
```

`pnpm run workspace:demo` builds the CLI and generates a synthetic 8-commit fixture repository at `out/workspace-history/repository` alongside a full workspace review (`out/workspace-history/review.html`).

### 1. Author, check, and render a change report (`archlens-report`)

An agent starts by running `facts` on the change (`node dist/cli/report.js facts --repo out/workspace-history/repository --base HEAD~2 --head HEAD~1`) to read the revision bindings, execution contexts, worker messages (`m1`), and changed lines. It then writes a YAML report such as [examples/authoring/export-worker.report.yaml](examples/authoring/export-worker.report.yaml) and runs `check`:

```sh
node dist/cli/report.js check \
  --report examples/authoring/export-worker.report.yaml \
  --repo out/workspace-history/repository --base HEAD~2 --head HEAD~1
```

Real output:

```text
Inventoried 51 → 52 paths. Analyzing inert source.
PASS report: bound to d4cc62a0b..c07003a5b, fingerprint matches
PASS lane page: anchored at apps/editor/index.html:1@head, context main
PASS lane worker: anchored at apps/editor/src/export.ts:1@head, context export.worker
PASS before/box export: modified: apps/editor/src/export.ts:3@base changed in code that existed at base
PASS after/box export: modified: apps/editor/src/export.ts:2@head changed in code that existed at base
PASS after/box render: added: apps/editor/src/export.worker.ts new at head; apps/editor/src/export.worker.ts:3@head all new lines
PASS after/arrow send: unmarked; its changed lines are shown by a marked endpoint box (apps/editor/src/export.ts:2@head, apps/editor/src/export.worker.ts:3@head)
PASS also: 1 changed files without an anchored element go to the also-changed line

PASS: 8 checks, 0 warnings
```

**Rejected false claim:** change the worker query anchor to claim `export.worker.ts` calls `format` instead of `render`, and `check` exits `1` and refuses to render:

```sh
sed 's/name: render/name: format/' examples/authoring/export-worker.report.yaml > out/false.report.yaml
node dist/cli/report.js check \
  --report out/false.report.yaml \
  --repo out/workspace-history/repository --base HEAD~2 --head HEAD~1
```

Real output (`exit 1`):

```text
Inventoried 51 → 52 paths. Analyzing inert source.
PASS report: bound to d4cc62a0b..c07003a5b, fingerprint matches
PASS lane page: anchored at apps/editor/index.html:1@head, context main
PASS lane worker: anchored at apps/editor/src/export.ts:1@head, context export.worker
PASS before/box export: modified: apps/editor/src/export.ts:3@base changed in code that existed at base
PASS after/box export: modified: apps/editor/src/export.ts:2@head changed in code that existed at base
FAIL after/box render anchor 1: Expected one result, got 0: step 2 sites({"kind":"call","target":{"name":"format"}}) found nothing.
  1 files("apps/editor/src/export.worker.ts")   1   apps/editor/src/export.worker.ts:1
  2 sites({"kind":"call","target":{"name":"format"}})   0
    sites({"kind":"call","target":{"name":"format"}}): 0 in the 1 module selected; 1057 found elsewhere: apps/editor/src/panels/panel00.ts:4, apps/editor/src/panels/panel00.ts:5, apps/editor/src/panels/panel00.ts:6
  limit dependency-types-off (typescript): installed dependency types are off, so calls into packages stay unresolved
FAIL after/arrow send: unmarked, but anchored code changed: apps/editor/src/export.worker.ts:3@head
PASS also: 1 changed files without an anchored element go to the also-changed line

FAIL: 2 failing, 0 warnings
```

Once `check` passes, render the review page (`out/export-report/report.html`, `diffs.html`, and agent text `report.txt`), or run both in one pass with `check --render` (disk caching is enabled by default via `$ARCHLENS_CACHE_DIR`, `$XDG_CACHE_HOME/arch-lens`, or `~/.cache/arch-lens`; pass `--cache <dir>` or `--no-cache` to override):

```sh
node dist/cli/report.js check \
  --report examples/authoring/export-worker.report.yaml \
  --repo out/workspace-history/repository --base HEAD~2 --head HEAD~1 \
  --render --out out/export-report
```

![ArchLens rendered report page showing Before and After lanes for moving export to a dedicated worker](docs/images/report.png)

For a template-based worked example with a rejected worker channel mismatch and an unverified `call` arrow labelled `not checked yet`, see [examples/authoring-loop/README.md](examples/authoring-loop/README.md).

### 2. Check a Mermaid diagram (`archlens-diagram`)

For an authored Mermaid flowchart ([examples/authoring/diagram-sample/architecture.md](examples/authoring/diagram-sample/architecture.md)) paired with a `.links.yaml` claim file ([examples/authoring/diagram-sample/arch.links.yaml](examples/authoring/diagram-sample/arch.links.yaml)), `archlens-review` checks supported box and arrow claims on the newest revision against the captured graph, and `archlens-diagram` prints the verdict and omitted links as compact text:

```sh
node dist/cli/review.js \
  --base-dir examples/authoring/diagram-sample \
  --head-dir examples/authoring/diagram-sample \
  --links examples/authoring/diagram-sample/arch.links.yaml \
  --out ../diagram-check

node dist/cli/diagram.js --report ../diagram-check --diagram arch
```

Real output:

```text
<!-- archlens:diagram id="arch" slice="overview" rev="After" links="sha256:391fe07da561" encoder="compact-text/1" -->
## Diagram arch (architecture.md:3 @ After)
- **Boxes (3)**: Editor(1f), Core(1f), Contracts(1f)
- **Backed (2/3)**: Editor->Core uses[2], Core->Contracts types[2]
- **No captured edge**: Core->Editor uses (0; 2 opposite: call/import; drawn against the dependency)
- **Omitted links (1 pairs)**: Editor->Contracts[2 type-import/type-reference]
```

## For agents: skills, text output, and query anchors

- **Skills:** Copy [skills/archlens-report/](skills/archlens-report/SKILL.md) into your agent's skills directory (`cp -r skills/archlens-report <agent-skills-dir>/`) to guide agents from `facts` through `check` and `render`. For structural code queries that narrow a code search step by step until the answer is a list of exact places, install the companion skill shipped inside `arch-engine` at `node_modules/arch-engine/skills/arch-engine-query/SKILL.md`. (`archlens-diagram` does not have an agent skill yet.)
- **Text output:** `archlens-report render` writes `report.txt` beside `report.html`; `archlens-diagram` prints compact overview and per-box text; `archlens-summaries` emits budget-capped per-folder `ARCHLENS.md` or flat orientation sections for **implementers only, never reviewers**; and `archlens-pictures` prints compact tab-separated view summaries (`overview.txt` + `cards/`):

    ```sh
    node dist/cli/pictures.js --report out/workspace-history --view link-changes --mode text --out out/pictures-link-changes
    sed -n '1p;3,5p' out/pictures-link-changes/overview.txt
    ```

    ```text
    # Link-change review (c2ea0c5 -> c05819455, 8 commits): 6 depth-3 production folders and 3 changed directed folder pairs (10 symbol/file EdgeDeltas).
    folder	contracts	2	5	1	1	1	0	0	0	0	0	1	0	0	0	0	0	0
    folder	core	1	2	3	3	0	0	0	1	3	2	2	3	0	0	2	0	0
    folder	editor	0	0	3	4	3	5	2	2	0	0	0	5	0	0	2	0	0
    ```

- **Query anchors:** In `report.yaml`, prefer `query:` anchors backed by `arch-engine`'s `.one()` over raw line numbers or substring matching. Queries skip comments and string literals, resolve aliased imports and calls across TypeScript/JavaScript, inspect Cargo crates, modules, `use` edges, and syntactic declarations/sites across Rust (no resolved Rust call targets), and fail with per-step and relaxed counts when a selector is empty or ambiguous:

    ```yaml
    anchors:
        - at: head
          query:
              - [files, 'apps/editor/src/export.worker.ts']
              - [sites, { kind: call, target: { name: render } }]
    ```

## Automatic comparison (one evidence input)

The automatic two-commit comparison (`pnpm run workspace:demo`, writing `out/workspace-history/review.html`) is one evidence input alongside authored reports and diagrams: it computes Change, Compare, Map, Matrix, Activity, and co-change History so agents can extract `facts` and humans can inspect underlying dependencies, contracts, and source lines.

To review your own repository and serve it locally on `127.0.0.1`:

```sh
node dist/cli/review.js --repo /path/to/your/repo \
  --base main --head HEAD --merge-base \
  --history --out ./reviews/my-branch

node dist/cli/serve.js --report ./reviews/my-branch
```

![ArchLens Compare view on the bundled demo: three source areas, with the changed connections between them highlighted and listed on the right](docs/images/compare.png)

## Languages

| Surface                                                           | TypeScript / JavaScript                                                        | Rust                                                                                                                                                             | Python / Go / Ruby                                                                                                                                                                                                                                                                                                   | Other languages (WGSL, YAML, Java, …)                                                                                                                                                                                                                      |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Report anchors                                                    | `query` (via `arch-engine`), `symbol`, `within` / `match`, `lines` + `quote`   | `query` (syntactic declarations, call sites and targets, `use` edges, Cargo crates via `arch-engine`), qualified `symbol`, `within` / `match`, `lines` + `quote` | `query` and qualified `symbol` (`file#QualifiedName`) via `arch-engine`'s tree-sitter layer (`added` passes for new symbols/fields in existing files; Python call arrows use scope-resolved syntactic relations, while Go/Ruby name-only matches stay `not checked` and fail `--strict`), `match`, `lines` + `quote` | `match`, `lines` + `quote` (`within` also supports WGSL; YAML declarations also open `query` and qualified `symbol` anchors; missing/unavailable grammars or listed languages without a grammar report `not collected` / `unknown` and never pass `added`) |
| Automatic execution lanes (`main`, workers, `message`/`transfer`) | Analysed statically                                                            | Authored lanes only (`anchored, not analysed`)                                                                                                                   | Authored lanes only (`anchored, not analysed`)                                                                                                                                                                                                                                                                       | Authored lanes only (`anchored, not analysed`)                                                                                                                                                                                                             |
| Automatic workspace graph                                         | Compiler-resolved imports, calls, types, heritage                              | Cargo workspace and standalone crates (`crates:` in reports, `Crates` family in Compare), modules, and `use` edges only (no Rust call edges or targets)          | Not analysed into automatic call/import edges in ArchLens                                                                                                                                                                                                                                                            | Not analysed into automatic call/import edges in ArchLens (YAML declarations are also opened in ArchLens reports; see [`arch-engine`](https://github.com/IvanZatravkin/arch-engine) for WGSL queries)                                                      |
| `archlens-diagram` edges                                          | Checked against captured TS/JS `analysis.edges` and execution `message` routes | Not checked (`archlens-diagram` reads TS/JS `analysis.edges` only)                                                                                               | Not checked (`archlens-diagram` reads TS/JS `analysis.edges` only)                                                                                                                                                                                                                                                   | Not checked (`archlens-diagram` reads TS/JS `analysis.edges` only)                                                                                                                                                                                         |

## What it checks and what it does not do

- **What `archlens-report check` verifies vs leaves unchecked:** It verifies revision binding, real-line anchors, diff-consistent `added`/`modified`/`moved` markers, TS/JS execution contexts, worker `message`/`transfer` routes, module ports/types, and report arrows. TS/JS `call`, `return`, and JSX `render` arrows use compiler-resolved evidence. Worker `message`/`transfer` arrows can use execution message `mN`; WGSL evidence uses Naga IR; Rust and Python call arrows use syntactic relations from `arch-engine`, while port signatures and host bindings are syntactic. `channel` arrows use data-only `channels[]` declarations to compare literal keys at configured send/receive calls; even matching patterns remain `not checked` and never count as worker messages. Port wires show `out → in` type mapping but need separate flow evidence: a Rust host binding and `frame:` resource for `gpu`, checked call anchors, a verified TypeScript return receipt, or worker `mN`. WGSL Naga IR checks shader bindings, structs, entry-point I/O, and `frame:` accesses. Wrapped payloads such as `JSON.stringify({type})`, Rust `serde`/enum dispatch, dynamic or switch dispatch, unresolvable or cross-language arrows, WGSL calls, and unbacked `gpu` wires remain `not checked`. Captions stay free text for the reviewer to judge.
- **Omitted links (`archlens-diagram` and `archlens-report`):** `archlens-report` reports omitted resolved internal TypeScript `call` links between drawn boxes per picture (with warnings in `check` and notes in `report.html` / `report.txt`), while `archlens-diagram` checks `.links.yaml` + Mermaid diagrams on the newest revision in compact text.
- **No interactive editing in HTML:** `report.html` and `review.html` are read-only; correcting an authored report happens in YAML and is re-checked with `archlens-report check`. `archlens-diagram` currently outputs compact text only (no HTML viewer).
- **Never runs target code:** everything is built from an immutable Git or directory capture; nothing is executed or uploaded.
- **Leaves `.env` files out:** `.env`, `.env.*`, `.envrc` and `*.env` are listed as added, changed or removed, but their contents are not captured. `.env.example`, `.env.sample` and `.env.template` stay readable.
- **Large repositories need `serve`:** reviews too big for a single HTML string open only through `node dist/cli/serve.js`. Keep review outputs private — they contain your source code.

## Commands

`archlens-query` needs the Rust program (see Install).

| Command              | Script                  | What it does                                                                                             |
| -------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------- |
| `archlens-query`     | `dist/cli/query.js`     | Runs the Rust query engine (`--batch -|@file`, single queries); `<package>/query` exposes `query`, `fromJSON`, `run`, `rule` |
| `archlens query`, `archlens report facts --query` | Rust CLI (`cargo run -p archlens-cli --`) | Runs a Git-history query and returns rows and gaps as JSON |
| `archlens-report`    | `dist/cli/report.js`    | Prints `facts`, checks `*.report.yaml` claims, and renders `report.html`, `diffs.html`, and `report.txt` |
| `archlens-diagram`   | `dist/cli/diagram.js`   | Prints compact agent text from checked `.links.yaml` + Mermaid diagram claims                            |
| `archlens-pictures`  | `dist/cli/pictures.js`  | Writes compact text summaries (`overview.txt`, `cards/`) or PNG overviews for review views               |
| `archlens-summaries` | `dist/cli/summaries.js` | Emits per-folder orientation sections for coding agents (implementers only, never reviewers)             |
| `archlens-review`    | `dist/cli/review.js`    | Captures two revisions or directories into a review bundle and checks `--links` diagrams                 |
| `archlens-serve`     | `dist/cli/serve.js`     | Serves a saved review on `127.0.0.1` with on-demand source and flow loading                              |

## Status and licence

Early release, before 1.0. Expect interfaces and the report format to change.

MIT licensed. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

**Reference:** every option, view, and limit is in [docs/reference.md](docs/reference.md), with deeper guides in [docs/](docs/).
