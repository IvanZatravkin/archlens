# ArchLens reference

The [README](../README.md) covers what ArchLens is, the demo and a first review. This page covers the options, views and limits in detail. Deeper guides: [views](views.md), [view semantics](v08-guide.md), [linked diagrams](linked-diagrams.md), [connectors and capture kit](connectors.md), [review folder format](review-tree-report.md), [summaries](summaries.md), [execution analysis](execution-analysis.md), [quality controls](quality.md) and [security](security.md).

No model, account, source upload, target-code execution, automatic Git fetch or CDN is required.

## Develop and test

Use the pnpm version pinned in `package.json` (`pnpm --version` should print `12.15.0`), with the pnpm executable on `PATH`, including for nested package scripts.

```sh
pnpm install --frozen-lockfile
pnpm run check      # fast checks
pnpm test           # build and unit tests
pnpm run test:browser
```

Browser checks need Python Playwright and Chromium (`requirements-browser.txt`); `CHROMIUM` selects an installed executable. Check populations, advisory lint findings and browser prerequisites are in [quality.md](quality.md). Private source and generated reports should stay outside Git (see `.gitignore`).

## A tour of the demo

`pnpm run workspace:demo` writes `out/workspace-history/review.html`. It is **synthetic**: eight fixture commits across a constructed 24-day interval, not a real team's work.

- Workspace opens **Change view** with one before/after route through captured static relationships. Inline gaps mark sites where static analysis stops. A captured literal Worker URL can name a separate entry file, whose construction sites have independent source links. Older captures may show a possible worker entry with unverified bindings. Boundary cues show folder pairs gained or lost between captures. Config and manifest cues use captured text and flag missing source. Pass `--flows <file>` on `archlens-review` (`node dist/cli/review.js`) to attach authored paired before/after flows first (bound to `baseRevision`, `headRevision`, and `fingerprint`, keeping the static route below); without `--flows`, a bounded **Hidden IR observations** picker indexes captured calls, static property observations, off-route collaborator signatures, and changed docs, tests and scripts. Select a box, arrow, anchor, observation, or cue to inspect its evidence.
- Select **Compare** for the combined change graph across source areas. Open an area to see relationships between its internal owners, then open folders/files or choose Owner neighborhood for file/declaration detail. Select an arrow to inspect canonical relationships, contracts, consumers and captured source. See [view semantics](v08-guide.md) for scope and omissions.
- Switch to Map and select the Editor → Core bundle to see its exact target surface, distinct consumers and site counts. A new one-use direct access remains visible beside a stable utility with over 1,000 call sites.
- Search `blendInternal`: ownership stays in the path and breadcrumbs; its consumer is exposed beside the same workspace. `Call / use` opens source without replacing the map. Close returns to the same selection.
- Switch Map → Matrix → Activity. The selection and visible hierarchy stay the same. The matrix uses **rows = consumers, columns = dependencies**.
- Activity exposes a temporary `runExport → trace` relationship introduced and removed during the interval. Select `preview.ts` and History to see repeated co-change with `settings.json`, including the support/denominators. Broad-commit inclusion is an explicit choice, not a hidden cleanup.

## Start from changes, not a known symbol name

The guide offers **Connections**, **Contracts**, **Changed areas**, and **Missing inputs**. Next/Previous review group selects the actual canonical evidence set and locates its endpoints. Low-breadth new connections are ordered ahead of larger changed connections, with explicit counts; this is not a code-smell verdict. The full complement is always available via guide continuation, hierarchy search and Files. No agent-authored narrative or risk score decides what exists.

TypeScript `paths` are not filesystem globs: a substitution can span multiple segments. Captured aliases, workspace package names and inventory distinguish project imports from declared packages or built-ins. A missing project target belongs under **Missing project inputs**; an unknown bare import belongs under **Unclassified imports**, not External packages. Neither is supplied with fabricated declarations or calls.

## Analyze a local interval

```sh
node dist/cli/review.js --repo /path/to/project \
  --base <integration-ancestor> --head HEAD \
  --history --structural-history \
  --cache /path/to/private-analysis-cache \
  --out ./reviews/period

node dist/cli/serve.js --report ./reviews/period
```

The second command prints the local `127.0.0.1` address. It serves read-only data: the page receives the review's relationships record by record when it opens and loads **full file text and flow detail on demand**. Keep its terminal open; Ctrl+C stops it. `--out` holds the review as a folder tree (`report/`, one part per repository folder; see [review-tree-report.md](review-tree-report.md)) and, when the review fits one browser string, a portable `review.html` that needs no server. A whole large repository opens only through the server. Both contain sensitive code or metadata; keep them private.

`--history` indexes first-parent commit activity. `--structural-history` additionally compares dependencies at every selected revision and is more expensive. It implies `--history`. History is **commits, not inferred PRs or independent features**. The base must be on HEAD's first-parent chain. For a feature branch, `--merge-base` can establish the base first. Default history limit is 200; larger intervals fail explicitly until `--history-limit` is raised. No hidden sampling.

`--broad-threshold 80` marks commits affecting at least 80 paths. A broad commit is not automatically a formatting change. Both net comparison and history retain tests/generated/configuration/documents. Current history filtering operates on file events, not guessed author intent.

Both `archlens-review` and `archlens-report` accept `--config` as inert JSON or YAML; JavaScript and TypeScript config files are refused. `include` selects matching file paths, while `exclude` always applies. `Cargo.toml`, `package.json`, `tsconfig*.json`, `jsconfig.json`, and `pnpm-workspace.yaml` bypass `include` but still obey `exclude`. During capture, the CLIs print inventoried and selected path counts per side; report checks issue one warning listing all changed files excluded by config. `archlens-review --no-html` writes the folder-tree report without `review.html` and prints sizes for written artifacts. Both CLIs show phase start/end progress; `--timings` adds elapsed phase timings and peak RSS.

**Changed together** in a selection's History detail ranks the files that changed in the same commits by how unlikely their shared commits are by chance: a one-sided hypergeometric tail, as in Fisher's exact test. Lift, shared versus expected commits and both totals stand beside it. Paths follow the renames Git detected in each commit to their newest names; moves Git did not detect stay separate files. Each partner is checked against the captured graph at the newest revision, in either direction: **direct link**, **no captured link**, or **not analysable** (documents, data, files outside the capture). Worker copies are not mapped yet, so "no captured link" cannot exclude a link through a generated copy, and it never proves independence: configuration, data and message channels leave no edge. Significant partners without a captured link come first. Partners that miss the chosen cut-off stay listed and greyed. Generated, test and broad-commit-only partners fold into counted groups. Deleted and history-only partners are marked. **Text for agents** gives the same ranking as compact text.

Folding uses the analyzer's test and generated tags. The default test patterns miss helper folders such as `test_utils/` and `testing/`. A trusted `--config` `tests` list replaces the defaults, so repeat them and add, for example, `"**/test_utils/**"` and `"**/testing/**"`. Documents and data files are tagged by the default patterns only, and binary files carry no tags.

For endpoint-only review omit history flags. For a snapshot omit `--base`. `--base-dir before --head-dir after` compares captured directories without fabricating Git chronology. Output files are never silently overwritten.

## What the diagrams count

A canonical relationship maps to exactly one visible bundle or an internal bucket. Expanding folders partitions that evidence; ancestors do not add duplicate calls. Explicit remainder nodes retain links outside the rendering budget.

Choose edge width by distinct source declarations, source files, target declarations or static sites. Calls, type uses, imports and other references retain separate subcounts. With all families selected, site width uses the largest per-family value rather than adding overlapping import/call/reference occurrences together. These are **static counts, not runtime invocation frequency**. Rust crate dependencies from captured Cargo.toml appear as the "Crates" family between crate folders.

A new direct import route is a review cue, not a proven boundary violation. Popularity is not public-API certification. Only configured rules produce violation labels. Colours retain topology identity: grey existing, green new, red removed; explicit +/− counts distinguish mixed bundles. Local control-flow edges retain revision membership.

## Commands for agents and reports

### Linked diagrams (`archlens-diagram`)

A YAML links file can tie a hand-written Mermaid diagram's boxes to code and state what each arrow claims. `--links file.links.yaml` (or a `diagrams` section in trusted configuration) checks those claims at the head revision; `node dist/cli/diagram.js --report <review dir> --diagram <id> [--box <id>]` prints the result as compact agent text. See [linked diagrams](linked-diagrams.md).

### Pictures and inert inputs (`archlens-pictures`)

`archlens-pictures` (`node dist/cli/pictures.js --report <review dir>`) lists available views, their text size and selected output mode. To write a text summary, specify a view and output directory, for example `node dist/cli/pictures.js --report reviews/pr --view link-changes --mode text --out reviews/agent/link-changes`, which writes `overview.txt`. In `--mode auto`, views with a picture renderer emit `overview.png` plus `cards/` when the summary is at least 25,000 bytes; `runtime-routes` and `runtime-delta` are text-and-cards only, including with `--mode text`. Pass inert project-produced runtime profiles (`runtime.json`), Istanbul coverage, test results, and diagram links via `--inputs <manifest>` (`archlens-inputs.json` or `runtime.json`) on `archlens-pictures` or `archlens-review`, with `--allow-revision-mismatch` to proceed when an input revision differs from the capture head. See [the view guide](views.md), [connectors and capture kit](connectors.md), [tools/capture-kit/README.md](../tools/capture-kit/README.md),.

### Change reports (`archlens-report`)

`archlens-report` (`node dist/cli/report.js`) checks and renders an authored change report. The `*.report.yaml` file (format `archlens-report/1`) binds a comparison to `baseRevision`, `headRevision` and the review `fingerprint`, or a single saved revision with `revision: SHA` (fingerprint optional). Anchors may use a symbol or file selector, and arrows may use a checked `message: mN`; see the [report skill](../skills/archlens-report/SKILL.md) for anchor selectors and examples. Free text is allowed only in caption fields. An optional `timings` section binds `base` and `head` to `--inputs` / `--inputs-base` Trace Event JSON (`axisLabel`, `unit`, `ticks`, and `tracks` by `thread_name` or `pid`/`tid`) to draw one shared-axis before/after time picture (hatched `"not measured"` for missing sides/tracks or `unmeasured: true` spans, plus per-span source, run, revision status and `resolutionUs` caveats in panels and `report.txt`); `check` rejects any authored width, start or duration. `archlens-report check --report change.report.yaml --review <review dir>` prints one PASS/FAIL/WARN line per rule and exits 1 on any failure: wrong or past-the-end lines, a missing quote or symbol, an anchor at the wrong revision, an `added`/`modified`/`moved` marker the diff contradicts, code outside its lane's execution context, a message whose direction or movement disagrees with the review, and free text outside captions. `render` refuses a failing report and writes `report.html` (one SVG lane picture per authored picture: a column per lane, boxes in their authored `row` order, call/return/message/transfer/GPU/render/channel wires and added/modified/moved badges; a lane without an execution context is captioned "anchored, not analysed"; click-to-code panels with the element's changed lines, an explore section with the enclosing procedure and its callers, term lines and an also-changed list), `diffs.html` for changed files only, and `report.txt` for agents (keeps the revision/comparison header, matched `fingerprint`, `note`, lanes with execution/anchored status, checked code quotes printed once with short `qN` references on repeats, `unmarked` for elements or frame steps without change markers, frame `resource versions` vs distinct resources, half-addressed wire single-endpoint checks alongside overall proofs, deduplicated referenced types, count scopes, and footer summaries). Before writing outputs, `renderReportText` verifies its emission ledger against the model and fails closed if any checked fact or owned port reference would be omitted or contradicted; with `--preview-faults`, unresolved port references and their faults stay in diagnostics while still exiting 1. Instead of `--review`, pass `--repo --base --head [--config]` to capture the revisions as `archlens-review` does. `archlens-report facts` prints, for the same inputs, the binding lines, execution contexts with the line that creates each, messages `m1…mN`, procedures whose context membership changed, changed files by category and analysis gaps. A picture's `empty` caption fills every lane without a box; `laneEmpty: { <lane id>: caption }` overrides it for one lane. The agent skill in [skills/archlens-report/](../skills/archlens-report/SKILL.md) walks an agent from a commit pair to a checked page; install it by copying the folder into the agent's skills directory (for example `cp -r skills/archlens-report <agent-skills-dir>/`), and copy it again after updating ArchLens. Outputs contain source; keep them private. Changed lines come from a Myers diff with an equal-cost slide rule, not from git itself: positions or counts can differ slightly from `git diff -U0`, and a change beyond 5,000 edited lines is reported as not computable.

Report arrows use `call`, `return`, `message`, `transfer`, `gpu`, `render`, or `channel`. TS/JS call and return arrows and JSX component `render` arrows are checked against compiler evidence; WGSL uses Naga IR, and Rust call/port/host-binding checks are syntactic. A data-only `channels[]` entry has an `id`, optional `label`, and `send`/`receive` endpoints; each endpoint declares `scope`, `call`, `keyArg`, and optional `keyProp`. The checker compares literal keys at those calls. A missing site, dynamic key, or unsupported pattern stays `not checked`; a matching key is only corroboration, never a verified proof or worker `mN` message. A key mismatch is a fault. Wrapped payloads such as `JSON.stringify({type})`, Rust `serde`/enum dispatch, and unmodelled dynamic or switch dispatch remain `not checked`.

`--strict` evaluates the final proof for each arrow: fault arrows fail, while `not checked` and `authored` arrows are listed as `UNKNOWN` and make the command exit 1. Compiler, worker-message, WGSL, and syntactic Rust proofs pass; warning counts alone do not fail strict mode. The strict text report prints the verified total and the Rust syntactic count on its own line.

### Orientation summaries (`archlens-summaries`)

`archlens-summaries` (`node dist/cli/summaries.js`) emits budget-capped per-folder Markdown orientation sections into `--out` from a pinned Git commit (`--repo`) or a saved review (`--report`). The default `--layout flat` writes `_root.md`, `<slug>.md`, `manifest.tsv`, and `manifest.json`; `--layout tree` writes `<out>/ARCHLENS.md`, `<out>/<rel-dir>/ARCHLENS.md` mirroring the repo's folders, and `<out>/.ignore` containing `!ARCHLENS.md` (listed as `ignoreFile` in `manifest.json`) and prints one suggested root `CLAUDE.md` line. ArchLens never edits `CLAUDE.md` or `AGENTS.md` and never writes into the analysed repository unless `--out` points there explicitly. Summaries and the root `CLAUDE.md` line are for **implementers only, never reviewers**. Installation scripts and the opt-in `ARCHLENS.md` layout are described in [summaries.md](summaries.md).

## Execution and evidence

Captured HTML module-script roots are discovered automatically. Other entries can be declared in trusted data-only configuration:

```json
{ "execution": { "entries": [{ "file": "src/main.ts", "kind": "browser-main", "mode": "app" }] } }
```

Pass `--config trusted-config.json`. An entry's `kind` is one of `browser-main`, `node-main`, `dedicated-worker`, `shared-worker`, `node-worker` or `unknown`; `symbol` also runs one named callable of that module after its initialization, and `callbacks` rules (`{ "module": "react", "export": "useEffect", "argument": 0, "trigger": "React effect" }`) say which library APIs call the function they are passed. A worker declared as an entry gets its own context but no creator and no messages: the configuration cannot name a creation site, so make the `new Worker(` call reachable from a main entry instead. Worker placement follows supported entry/call/callback/port patterns, never directory names. A type is not an executable object. Unknown callbacks, protocols, imports or missing source remain gaps. See [execution-analysis.md](execution-analysis.md).

Selecting a declaration exposes its existing signature, unified flow, caller evidence and execution inspection. A small edit is a modified function that adds or removes no declaration and keeps every gate and guarded step at its position, kind and guarding branch; condition, step and signature text may change. It opens as its changed lines and callers instead, with its flow behind Show flow. Markdown/JSON/binary and unsupported files remain in Files. Full-index search is independent of the diagram budget. Camera and detail position survive source peeks; workspace Previous/Next restore investigations. Source inspection uses one reversible pane, not stacked dialogs.

## Deliberate limits

- No automatic behavior/correctness verdict. Source graphs and worker contexts are bounded static analysis, not recorded executions or a complete call graph.
- History activity is file-level. Co-change shows support, denominators and a chance level, not causality. Structural history records relationship events, not a complete per-commit execution/ownership history.
- The local server separates source and flow loading; metadata/graph queries still run in the browser. This is not yet a persistent graph database or fully paginated server query engine.
- Cache entries are complete snapshot analyses keyed by all captured source, compiler implementation/options and scope. This is safe conservative reuse, not incremental AST invalidation. Keep the tool/cache trusted and outside agent-controlled modifications.
- Clustered layout uses a deterministic, collision-resolved spring pass on the visible frontier, including phones. It is settled, not a live animation; proximity is a qualitative placement cue, not a score. Filters → Map layout → Hierarchy uses ELK compound routing and parent frames. Expanded scopes can be collapsed in the detail panel; Previous investigation also restores them. Very large deliberately expanded scopes can still require scrolling.
- Metrics, hover and representation changes preserve geometry; expanding a hierarchy can move siblings. A user-expanded canvas may need scrolling. No claim of perfect incremental layout or human time savings.
- The bundled multi-week example is synthetic; ArchLens has not yet been validated on a real team's multi-week history.
- Viewport emulation does not establish behaviour on physical Android devices or with screen readers.
