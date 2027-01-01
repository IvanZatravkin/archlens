# Folder-tree review report — architecture note

**Status:** implemented design note for the folder-tree review report format.

## What this changes and why

`archlens-review` cannot review a whole sample A or sample B tree. It assembles the complete review in memory and then
writes it as one `review.json` string and one `review.html` that embeds the same string
(`src/cli/review.ts:159-160`, `src/core/html-export.ts:45`). Every reader parses that one file. The report
identity is a SHA-256 of that one string (`html-export.ts:66`).

The proposal: `archlens-review` writes a **folder-tree report**. The report's directory tree mirrors the
repository's folders. Each folder stores its complete share of the review evidence, once, as one record per
line. Each folder's small manifest names its children and their digests, so the root manifest's digest identifies
the whole review. No stage builds a string or a file whose size follows the whole repository. Readers compose
the records back into today's in-memory `ReviewViewsData`, so the views and agent-text code keep working unchanged. Folders are storage only (no per-folder digest in the review UI), whole
trees open through `archlens-serve`, and a standalone `review.html` is written only when the review fits.

## Baseline on current main

Both whole trees fail today, at the same place: the first whole-report string. Capture and analysis finish; the
run then stops in `JSON.stringify(data)` for `review.json` (`src/cli/review.ts:159`) with V8's
`Invalid string length`, exits 1, and leaves the output directory empty (no `--history`, so nothing was
written before it). Neither capture limit in `src/review/snapshot.ts` (`maxFiles`, `maxTotalBytes`) was reached.

Commands, run from the clone at `a4595fc` (current `origin/main`) through the shared command queue, one at a time,
with no subtree config, the pinned commits read through `--repo` (both working trees are dirty), and output in
`/work/sample-repo/evidence/baseline/`, outside every Git repository:

```text
node dist/cli/review.js --repo /work/sample-repo-a --base <base-rev-a> \
  --head <head-rev-a> --title "sample A whole tree baseline" --out <evidence>/sample-a-cli
node dist/cli/review.js --repo /work/sample-repo-b --base <base-rev-b> \
  --head <head-rev-b> --title "sample B whole tree baseline" --out <evidence>/sample-b-cli
```

A preload printed wall time and the kernel's peak resident memory. A second script, kept with the evidence and
not in Git, replayed the same capture and `assembleReviewBundle` call to time the stages and measure every field
of `ReviewViewsData`. Sizes below are lengths of `JSON.stringify` output in Mi (2^20 characters), the unit of the
engine's string limit of just under 512 Mi (`buffer.constants.MAX_STRING_LENGTH`, 536,870,888).

|                                                                         | Sample A                                              | Sample B                         |
| ----------------------------------------------------------------------- | ----------------------------------------------------- | -------------------------------- |
| Paths at base → head                                                    | 4623 → 4628                                           | 5746 → 5749                      |
| Result                                                                  | `Invalid string length` writing `review.json`, exit 1 | same                             |
| Wall time                                                               | 121 s, of which assembly ~115 s                       | 112 s, of which assembly ~107 s  |
| Memory after assembly                                                   | ~1.4 GiB resident, ~1.1 GiB heap                      | ~1.5 GiB resident, ~1.1 GiB heap |
| Peak resident memory (kernel)                                           | 2.3 GiB                                               | 2.5 GiB                          |
| Whole review, summed by field                                           | ~573 Mi (112% of the limit)                           | ~515 Mi (101% of the limit)      |
| Edges (with before/after copies 187 / 166 Mi)                           | 290 Mi                                                | 259 Mi                           |
| Nodes                                                                   | 82 Mi                                                 | 66 Mi                            |
| Source text                                                             | 53 Mi                                                 | 76 Mi                            |
| Decision flows, base + head                                             | 96 Mi                                                 | 76 Mi                            |
| Execution, unknowns, file deltas, artifacts                             | 19, 19, 11, 2 Mi                                      | 16, 16, 4, 3 Mi                  |
| Repository-level fields (incl. `review.base/head` meta, diagnostics: 0) | < 1 Mi                                                | < 1 Mi                           |
| Counts: nodes / edges / cross-folder edges                              | 26829 / 60709 / 27751                                 | 23772 / 54719 / 25407            |
| Folders with records                                                    | 662                                                   | 482                              |
| Largest folder part / largest one-file share                            | ~15 Mi / ~4 Mi                                        | ~21 Mi / ~6 Mi                   |
| Flattest folder                                                         | 116 files                                             | 158 files                        |
| Largest single record                                                   | 1.1 Mi (a file delta)                                 | 1.7 Mi (one file's source)       |
| Nodes with no file (go to the root part)                                | 195                                                   | 281                              |

The gap between the resident memory after assembly and the kernel's peak is, we infer, the failed attempt to build
the string; the one-second sampler did not see it. That is not checked further, and nothing below depends on it.

**What the baseline changed in this design.**

- Only the writing and reading of the report must change. Capture and analysis already handle both trees in
  about two minutes and 1.1 GiB of heap, so the design adds no limits or streaming to them, and Node readers that
  hold the composed review (as the producer does) fit in the same heap.
- Sample B misses the limit by about 1%, sample A by about 12%. Trimming the single file (for example dropping the
  before/after copies on edges) would make both fit today and fail again as the trees grow; it is listed under
  "Alternatives rejected".
- No folder needs splitting. The largest folder part is about 4% of the limit and the largest record is under
  2 Mi, so the rule "a part holds only its folder's direct files, one record per line" needs no size threshold.
- The standalone `review.html` will be refused for both whole trees, so `archlens-serve` is their only viewer.
- What the served browser has to hold at open is large; see "Served viewer".

## Stored layout

`archlens-review --out <dir>` writes:

```text
<dir>/
  report/                  the folder tree; mirrors the repository's directories
    folder.json            root manifest: format marker, repository-level data, children, digests
    items.ndjson           records owned by the repository root folder
    src/
      folder.json          folder manifest: own part digest, children names and digests
      items.ndjson         records owned by src/ (its direct files only)
      app/ ...
  history.json             only with --history; unchanged sidecar, its digest is in the root manifest
  review.html              only when the composed review fits one browser string (see "Standalone HTML")
```

**A record** is one line of JSON: `{"f": family, "s": side?, "k": key?, "i": index, "v": item}`. `i` is the
item's position in today's array (or object insertion order), so composing restores the exact order that
consumers such as `changedCallables(data)[0]` depend on. Every line is written and parsed on its own; the
largest string any stage handles is one record.

**Which folder owns a record.** Every item goes to the folder of the one file it belongs to; items with no file go
to the root. Each item is written exactly once. Cross-folder edges are stored once, with their consumer.

| Today's field (`ReviewViewsData` / `Review`)                                                                                                                                                                                                                                                                                                                                                                                                                                      | Family                          | Owning folder                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `review.nodes[]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `node`                          | folder of `after?.file ?? before?.file ?? file` (the rule `WorkspaceIndex` already uses, `src/workspace/index.ts:69,107`); no file → root             |
| `review.edges[]` (with evidence, occurrences, before/after)                                                                                                                                                                                                                                                                                                                                                                                                                       | `edge`                          | folder of the edge's **source** node — the consumer. Cross-folder edges are stored once, never at both ends or an ancestor                            |
| `review.files[]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `fileDelta`                     | folder of `path`                                                                                                                                      |
| `review.unknowns.base[]` / `.head[]`                                                                                                                                                                                                                                                                                                                                                                                                                                              | `unknown` + side                | folder of `file`                                                                                                                                      |
| `review.sources.base` / `.head` (`path → text`)                                                                                                                                                                                                                                                                                                                                                                                                                                   | `source` + side + key           | folder of the key                                                                                                                                     |
| `review.findings[]`                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `finding`                       | folder of the first evidence location's file; none → root                                                                                             |
| `review.base.inventory[]` / `review.head.inventory[]`                                                                                                                                                                                                                                                                                                                                                                                                                             | `inventory` + side              | folder of the path                                                                                                                                    |
| `decisions.base/head.functions` (`id → FlowFunction`)                                                                                                                                                                                                                                                                                                                                                                                                                             | `decisionFunction` + side + key | folder of `location.file`                                                                                                                             |
| `decisions.base/head.calls[]`                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `decisionCall` + side           | folder of `location.file`                                                                                                                             |
| `execution.base/head.{contexts, procedures, reachable, bindings, events, messages, gaps}[]`                                                                                                                                                                                                                                                                                                                                                                                       | `execution.<array>` + side      | folder of the item's file (`entryFile`, `file`, `location.file`; `reachable` through its procedure; `messages` through their send event); none → root |
| `artifacts[]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `artifact`                      | folder of `path`                                                                                                                                      |
| everything else: `schemaVersion`, `title`, `note`, `inventoryComplete`, `initialFunction`, `moduleRoots`, `workspace`, `changeFlows`, `diagrams`, `runtime`, `runtimeDelta`, `coverage`, `testResults`, `spans`, `gates`; `review.{schemaVersion, toolVersion, title, fingerprint, policy, summary, limitations}`; `review.base/head` minus `inventory` and `diagnostics`; `decisions.schemaVersion`; `execution.schemaVersion` and each side's `complete`, `converged`, `passes` | —                               | root manifest, field `repository`                                                                                                                     |
| `review.base/head.diagnostics[]` (plain strings, no structured file)                                                                                                                                                                                                                                                                                                                                                                                                              | `diagnostic` + side             | root part, one record each                                                                                                                            |
| `history`                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | —                               | `history.json` sidecar, as today (`src/cli/review.ts:158`)                                                                                            |

The repository-level fields in the root manifest are small and do not grow with folder count, with one exception
that is bounded elsewhere: connector results (`coverage`, `testResults`, `spans`, `gates`, `runtime`) come from
inputs the connector host caps at 64 MiB each (`docs/architecture.md`, Connectors). Diagnostics can grow with the
number of files but are plain strings without a structured file (`src/core/model.ts:130`), so they are records
in the root part rather than manifest fields; both whole trees had none.

**Parents compose upward.** A folder's `folder.json` holds its path, its own part's digest and record count, and
one entry `{name, digest}` per child folder. A folder's digest is the SHA-256 of its `folder.json` bytes, so a
parent's digest covers its whole subtree, and the root digest covers the review. A reader can open the root and
walk only the folders it needs. The manifests carry no derived counts or summaries: nothing reads them today,
and folders are storage only.

**An oversized folder.** A folder's part holds only its own direct files, and is written and read one record at a
time. A huge flat or generated folder makes a large file but never a large string, so it needs no splitting and
no size threshold. The only unit that cannot be divided is one record: one captured file's source text (capped
by `maxFileBytes`, default 2 MiB) or one declaration's or edge's evidence. If one record ever fails to serialize,
the writer stops and names it; it never truncates. The largest record on whole sample A and sample B is in the
baseline.

**Name collisions.** Report files are created with the `wx` flag, as today. A repository directory named
`folder.json` or `items.ndjson`, or two directories that differ only in case on a case-insensitive filesystem,
make the write fail with that path named, instead of merging two folders silently.

## Identity

The report identity's `model` becomes the root digest. The `renderer` half is unchanged. Today identity hashes
the whole embedded JSON (`html-export.ts:66`), and the served page hashes the _slimmed_ JSON
(`src/server/review.ts:36-37`), so a citation saved in the served viewer does not restore in the standalone HTML
of the same review. With the root digest, both pages of one review share the `model` half. The `renderer` half
still differs, deliberately: it hashes the page's security policy (`html-export.ts:67`), and the served page's
policy allows requests to its own server where the standalone page allows none (`html-export.ts:59`).
`readCitation` checks both halves (`src/review-viewer/citation.ts:242-246`), so a citation still restores only in
the same kind of page it was saved in. A citation saved from an old single-file report carries the old hash, so
`readCitation` keeps rejecting it as a different report.

Digests are stable for the same review because records are written in array order with the same key order
`JSON.stringify` already relies on for today's hash. The reader recomputes each part's digest while reading
and stops on a mismatch or a missing part, naming the folder. A partial view is not possible.

## Reading

One Node loader (`readReviewReport(path)`) replaces the five places that parse the report today
(`src/cli/pictures.ts:77-81`, `src/cli/summaries.ts:47-51`, `src/cli/diagram.ts:35`, `src/cli/serve.ts:17`,
`src/cli/report.ts:47`). It reads the manifests from the root down, streams each `items.ndjson` line by line,
verifies digests and composes `ReviewViewsData`. `archlens-pictures`, `archlens-summaries --report`,
`archlens-diagram --report`, `archlens-report --review` and `archlens-serve` take the report directory (the
`--out` of `archlens-review`). Their facts and encoders are untouched, so their output for the same review is
unchanged.

The composed review is held as objects, as the producer already holds it, so Node readers need the same heap
as the producer (baseline above). No reader builds a whole-report string.

**Old reports.** The loader takes the `--out` directory or its `report/` folder. Given a file instead, or a
directory without a folder-tree root, the
loader stops with one message for every reader: "`<path>` is a single-file ArchLens review, the format before
folder-tree reports. Run archlens-review again to regenerate it." A root with an unknown format version gets the
same message. `.json.gz` input, which only existed to shrink the single file, is retired with it.

## Served viewer

The Map, Matrix, guide and Activity views iterate every relationship on each projection and filter each edge
by family, tests, generated code and change status, across mixed expansion depths
(`src/workspace/projection.ts:125`, `src/workspace/guide.ts:127,216,237,273`, `src/workspace/history.ts:136`,
filters at `src/workspace/index.ts:217-225`). So the browser needs the relationship topology of the whole
review, not just the open folders.

`archlens-serve` therefore:

1. loads the report with the loader into Node memory (as it parses `review.json` today);
2. serves the page with only the repository-level data embedded and `workspace.lazy` set, as `slimReport` does
   now (`server/review.ts:6-14`);
3. adds one route, `/api/records`, checked against the page's stored review digest and source fingerprint like the existing routes, that streams every record except
   `source` and `decision*` — the families the served viewer already loads on demand — one line at a time;
4. keeps `/api/source` and `/api/flow` as they are.

Every local evidence request carries the stored review digest from `report-identity` in a same-origin header and the source fingerprint in its query. A listener restarted with another saved review rejects the old page's records, source and flow requests with HTTP 409; reload the page to use the new review.

The page's bootstrap reads `/api/records` as a stream, splits lines, composes the same `ReviewViewsData` the
standalone page parses today, and then starts the viewer. The bundle already runs inside an async wrapper after
an await for compressed reports (`html-export.ts:55-58`), so `app.ts` keeps its start-up code. Source and flows
keep loading on selection through `src/review-viewer/lazy.ts`.

The browser then holds what the served viewer holds today: everything except source text and decision flows.
The baseline gives its size. For whole sample A that
is ~424 Mi of record text, for sample B ~363 Mi. Streaming it record by record avoids the string limit, but the
browser then holds those records as objects, and how much memory that takes in Chromium has not been measured. It
is the main open risk of this design. The first implementation step therefore measures the served bootstrap on
whole sample A in Chromium before anything is built on it. If the page cannot hold it, the next lever is to defer each
edge's and node's before/after copies and the edges' evidence lists, loaded on selection like source text: that
leaves ~112 Mi for sample A and ~90 Mi for sample B at open. It is not free. Site counts, change status and evidence
views read those fields at open (`src/workspace/index.ts:267,284`, `src/review/queries.ts:217`,
`src/review/change-view.ts:27-51`, `src/workspace/grid.ts:427-433`), so it would change what those views can
show before a selection. Changing what those views show before selection would be a separate product decision, not taken silently.

## Standalone HTML

`archlens-review` still writes `review.html` when the review fits, rendered from the composed data exactly as
today (including the gzip path above 12 MiB). Fitting means the embedded JSON and the whole page are shorter than
the longest string the JavaScript engine allows (`buffer.constants.MAX_STRING_LENGTH`, 2^29−24 UTF-16 units on
64-bit V8, the same limit in Chromium). This is the engine's own limit, not a chosen threshold. The writer sums each
record's escaped length while writing the tree, and `src/core/html-export.ts`, which assembles the page, answers
whether that JSON plus the page around it fits before any string is built; a compressed page is checked again once
compressed. When the review does not fit,
`review.html` is not written and the run says so: "review.html not written: this review is N MB of data, more than
a browser can hold in one string. Open it with `archlens-serve --report <dir>`." The scripts that re-render HTML
from a saved report use the same rule.

## Who changes

The producer writes through one function, `writeReviewReport(out, data)`, used by the CLI and by every fixture
script that writes `review.json`/`review.html` today. The pure partition and composition (`src/review/tree.ts`)
import no Node modules, so the browser bootstrap reuses the same composition. File writing, reading, digests and
the old-format message live in a Node adapter beside `src/review/snapshot.ts`. `renderReportHtml` takes the
identity as an input instead of hashing its payload, so identity no longer lives in the shared HTML assembler.

### Sites on current main (a4595fc), by what each does with the report

Re-derived with `rg 'review\.json|renderReviewViews\(|readReport\(|serveReview\(|slimReport|review-data'` over
`src scripts tests tools skills docs`. Modules that only use the in-memory `ReviewViewsData` type are not sites:
composition restores that type.

- **Writers (move to `writeReviewReport`):** `src/cli/review.ts:157-160`. Fixture scripts that write
  `review.json` and `review.html` themselves: `scripts/build-{change-view-fixture,decision-examples,
  density-fixtures,execution-examples,flow-fixtures,project-examples,review-examples,review-self,
  workspace-examples}.cjs`, `scripts/scale-workspace.cjs`. `scripts/build-examples.cjs:67` writes the legacy
  `archlens` report and stays.
- **Re-renderers (read a saved report, write HTML):** `scripts/rerender-review.cjs`,
  `scripts/refresh-report-assets.cjs`, the inline Node in `scripts/capture-review-images.py:140-155` (it also
  hashes `review.json` as `modelFileSha256`; that becomes the root digest) and
  `scripts/review-images-browser-tests.py:21-25,107-109`, `scripts/workspace-grid-browser-tests.py:45`.
- **Node readers (move to `readReviewReport`):** `src/cli/{pictures,summaries,diagram,serve,report}.ts`. The
  last is new since the analysis: `archlens-report --review review.json` (`src/cli/report.ts:21,29,46-47`).
- **Server and browser:** `src/server/review.ts` (`slimReport`, `serveReview`), `src/review-viewer/app.ts:34`
  (`#review-data`) and `:748` (`#report-identity`), `src/review-viewer/lazy.ts`, `src/core/html-export.ts`.
- **Browser tests that read the embedded data:** `scripts/browser-tests.py:30` (reads `out/demo/review.json`),
  `scripts/change-view-browser-tests.py:200,666,687` (the last two read private sample project captures in the old format
  and skip when absent; those captures need regenerating). The other Python browser scripts only open
  `review.html` of small fixtures, which is still written.
- **Tests:** `tests/{review,git-cli,connectors,flows,pictures,summaries,diagram,report,runtime}.test.cjs` read
  `review.json` from a CLI run; `tests/{server,change-view,flows,runtime}.test.cjs` call `slimReport`;
  `tests/{citation,report-compression,review,flows}.test.cjs` call `renderReviewViews`;
  `tests/visual-tokens.test.cjs:106` calls `renderReportHtml('review', {})` and must pass an identity once the
  renderer takes it as input.
  `tests/summaries.test.cjs:346-356` and `tests/runtime.test.cjs:437` write a modified report file and must write
  it with the tree writer. `tests/runtime.test.cjs:1161,1223` read a private `.json.gz` capture and skip when it
  is absent; with `.json.gz` retired those cases need a regenerated capture.
- **Docs and help:** `README.md` ("Analyze a local interval"), `docs/architecture.md:5` ("one versioned JSON
  report") and its pipeline line "standalone HTML + complete JSON", `docs/{summaries,views,linked-diagrams,
  view-semantics,HANDOFF}.md`, `tools/capture-kit/README.md:51`, `skills/archlens-report/SKILL.md:21`, and the help
  text in `src/cli/{review,serve,pictures,summaries,diagram,report}.ts`, and the agent-text line "execution in
  review.json lists them all" (`src/report/facts.ts:272`). Versioned historical records stay as
  they are.
- **Out of scope and unchanged:** the legacy `archlens` CLI (`src/cli/main.ts:49,78`) writes its own report from
  another model; atlas shares `renderReportHtml` but has no identity.

## Size estimate against the budget (~900 production / ~400 test lines)

Estimates of non-blank, non-comment lines, by kind. They are judgements from reading the sites above, not counts.

| Kind                 | Work                                                                                                                                                                                                                                                                           | Net lines        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- |
| Production, new      | pure partition and composition with the ownership table (`src/review/tree.ts`)                                                                                                                                                                                                 | ~170             |
| Production, new      | Node writer and loader: manifests, digests, line streaming, old-format message                                                                                                                                                                                                 | ~150             |
| Production, changed  | `review.ts` writes through the tree and the HTML fit rule; `html-export.ts` takes identity as input                                                                                                                                                                            | ~+20             |
| Production, changed  | server: root-only page plus `/api/records` stream replace `slimReport`                                                                                                                                                                                                         | ~+25             |
| Production, changed  | browser bootstrap reads the stream and composes before the viewer starts                                                                                                                                                                                                       | ~+50             |
| Production, changed  | five CLI readers use the loader; duplicate `readReport` and `.gz` handling removed; help texts                                                                                                                                                                                 | ~−10             |
| **Production total** |                                                                                                                                                                                                                                                                                | **~400 of ~900** |
| Scripts              | ten fixture writers and four re-renderers call the shared writer or loader                                                                                                                                                                                                     | ~+20             |
| Tests, new           | composition equals today's review family by family with every item once; digest same/different; old-format refusal through the loader and one CLI; `review.html` refused past the limit (limit passed as a parameter); missing or altered part refused; served stream composes | ~+200            |
| Tests, changed       | ~13 test files read the report through the loader instead of `JSON.parse`                                                                                                                                                                                                      | ~0               |
| **Test total**       |                                                                                                                                                                                                                                                                                | **~200 of ~400** |
| Docs                 | README, architecture, views, summaries, linked-diagrams, view-semantics, capture-kit README, report skill, CLI help                                                                                                                                                                 | ~40              |

The production estimate is well inside the budget because composition restores today's object, so no view, fact
builder or encoder changes. The cost that is not in lines is memory: browser and Node readers hold what they
hold today, which is the risk named under "Served viewer".

## Alternatives rejected

- **One record-per-line file for the whole review.** Fewest lines of code, and it removes the string limit. It is
  still one file the size of the repository, which fails the folder-tree design goal.
- **Parents store aggregates; the browser loads a folder's part when the folder is expanded.** This was the
  analyst's reading of "composed upward". The Map, Matrix, guide and Activity views filter every edge and mix
  expansion depths (sites under "Served viewer"). Answering them from stored aggregates needs one set of counts
  per filter combination (relationship family × tests × generated × changes-only: 32) for every pair of visible
  containers at every ancestor level. That is derived data stored many times over, plus a second implementation
  of the projection, guide, history and comparison logic and of the conservation check (`docs/v07-decisions.md:26`).
  It is far past the budget and duplicates a mechanism. The folder tree stays the storage; the browser loads the
  topology once, streamed, and evidence on demand.
- **Cross-folder edges stored at the lowest common ancestor.** Every edge between two top-level folders would
  land at the root, so the root part would grow with the repository. Storing an edge with its consumer keeps each
  part bounded by its own folder's code.
- **A flat set of content-addressed parts with one index.** Bounded strings, but the index grows with folder
  count and the layout stops following the folder tree.
- **Answer the views on the server (a query layer).** `docs/ARCHLENS-NEXT.md:182,199` proposes a query layer
  that owns adjacency and filtering and bounds each presentation query, in a loopback local app for large
  repositories. That document is marked a historical proposal, not current direction, and the project map
  records no direction on it. It would keep the browser small: `archlens-serve` already holds the composed review
  in Node, and `WorkspaceIndex` (`src/workspace/index.ts`) is pure and runs in Node tests. It is not chosen now
  because every view, the guide, history, comparison, inspection and citation run in the browser over the whole
  in-memory review (`src/review-viewer/app.ts:57`). Serving them per query means an API for each and a second
  execution path beside the standalone page, far past the budget. It stays the larger answer if the browser
  cannot hold a whole tree; see open question 3.
- **Keep `review.json` and write or read it with a streaming JSON library.** The file stays whole, every reader
  needs a streaming parser for one file, and the browser still cannot hold it.
- **Trim the single file until it fits.** Dropping the before/after copies on edges and nodes (~240 Mi on sample A)
  would bring both whole trees under the limit today. The file would still grow with the repository and fail
  again, and the views read those copies, so the trim is a view change as well.

## Independent design comparison

An independent pass was given the problem, the design constraints, and the code pointers without seeing this note.

That pass reached the same structure independently: each folder stores its direct files' items, edges are stored
once with their source node, unlocated data stays at the root, folder descriptors commit to ordered child
hashes so the root hash is the model identity, one host reader composes today's object for every Node consumer,
and the browser loads the whole relationship topology because the projection filters every edge across mixed
depths. Its points this note adopts: the root manifest is written last, so an interrupted run never leaves a
readable report; history is stored once (today `review.json` and `history.json` both carry it); and the old
format is refused before a legacy file is read or decompressed whole.

  Where the two designs differed, and why this note does not follow the alternative:

- **Fixed-size numbered pages instead of one record per line.** Pages need a chosen byte limit; records per line
  need none, because no stage ever joins records into one string.
- **The browser loads everything, including source text and decision flows, so served pages can cite.** That
  makes the browser hold the whole review, which is the size that fails today. This note keeps today's on-demand
  source and flow loading and puts citations in served pages below.

A whole-repository serialization check also noted two paths outside the report:
the review fingerprint stringifies one `[path, hash]` pair per captured file (`src/core/diff.ts:272-283`),
which grows with file count but not content (about 100 bytes per file) and stays; and the optional `--cache`
for history serializes one whole analysis per snapshot (`src/workspace/cache.ts:29-58`), which this change
leaves as it is. A whole-tree review with `--history --cache` is still limited by that cache path; this note
did not measure it.

## Open design questions

1. **Citations in served pages.** Today a served page cannot save an exact citation ("Exact citation requires a
   standalone report with embedded evidence.", `src/review-viewer/app.ts:748-756`, `citation.ts:240-248`). Whole
   trees will only open served. With the root digest, the served page's `model` identity no longer depends on
   which data it embedded, and its `renderer` identity is the same for every served page of one build, so a
   citation saved in a served page can be checked when that review is served again. A served citation still does
   not open in the standalone HTML, because the two pages' security policies differ (see "Identity"). Lifting the
   restriction (`citation.ts:247`) also needs the cited source loaded before checking, roughly 20 lines.
   Design choice: lift it so whole-tree reviews can be cited.
2. **Whole topology at open, not folder on expand.** This design loads every relationship when the served page
   opens, and loads only source text and decision flows on demand. Loading folders only when expanded is rejected
   under "Alternatives rejected" because every view filters every edge.
3. **If browser memory measurement fails.** Three fallback directions, from smallest to largest: (a) defer
   before/after copies and edge evidence to selection (see "Served viewer"; about 112 Mi at open for sample A);
   (b) move the views' queries to the server, as the historical `docs/ARCHLENS-NEXT.md` proposed (see "Alternatives
   rejected"), so the browser holds only what is on screen, at the cost of a second execution path; (c) treat a
   whole-tree page as unsupported and review whole trees only through `archlens-summaries` and the pictures.
   Direction (a) keeps one viewer if fallback is needed.
