# ArchLens 0.8: what the new views mean

## Combined source comparison

Compare opens one graph of captured source structure across named changed areas, including areas outside the independent Map rendering budget. Arrows run from consumer to dependency. Added owners are green; removed owners are red with dashed borders; retained changed owners are amber. Unknown presence stays explicit. Removed and added canonical identities remain distinct, even with equal signatures. Owners describe source containment, not inferred business responsibilities or certified semantic moves.

Open an area, folder or file to refine its internal graph; Area root restores the whole area. File scope shows top-level declarations. Owner neighborhood provides file or declaration/member detail with two connections per page, using the same combined renderer. Owners without drawn between-owner connections remain named below the graph, with their internal groups accessible.

The opening draws local changed connections and their retained members. Outside connections lists the named consumers/dependencies, including external and unresolved inputs; choose one to trace it alongside the local graph. Clear selection removes that context route. Connections retains every eligible pair and its exact before/after member sets. Unchanged context adds unchanged-only local groups and owners. Revision accounting separates drawn, internal, context not drawn, unchanged-only omitted (or neighborhood off-page), filtered, unmapped and outside-scope memberships. Each complement opens paged canonical source evidence, including evidence excluded by the current relationship filter.

ELK routes the union through separate endpoint ports. Selection or keyboard focus emphasizes a route and its owners. Locate graph owner centers any owner at readable size; phones also show a full-topology navigator. Dense graphs can require scrolling. The graph camera and outer comparison scroll are retained through independent views and citations. Select an arrow or internal group to inspect canonical relationships, both revisions' sites and source; detailed member deltas stay in inspection and Connections. Map, Matrix, full search and Files remain independent navigation paths.

Every area's Evidence gaps section includes all recorded before/after observation classes with paged source sites, plus unavailable artifact sides. It is independent of relationship filters. Observations may overlap and are not a count of distinct missing dependencies. Test/generated filters use analyzer tags; untagged code is not certified product code. The graph is AST-derived declaration/member/static-relationship evidence, not complete syntax or runtime coverage. Fixed endpoint comparison excludes live WIP and remains available without history.

Pair presence is derived from both revision quotients, independently of member changes. Red/green arrows mark removed/added aggregate pairs; amber marks retained pairs with changed members. Internal groups show “Δ members” for changed membership, including equal-count replacements; unchanged internal groups say “retained”. Retained adjacency does not establish unchanged architecture or behavior. Selected interactions show each revision's observed test-tagged, untagged and unknown consumer contributions; untagged is not a certified product population. Relationship evidence renders the recorded import specifier, entry file, implementation file and route kind. Missing route fields remain unknown; a definition target alone proves neither a deep import nor a public-entry bypass.

## Private review image sets

After building ArchLens, capture an existing standalone model with the same Chromium/Playwright prerequisites as the browser checks:

```sh
python scripts/capture-review-images.py /private/report /private/new-image-set --budget 4
```

The destination must be new. The script copies the model unchanged, renders its HTML twin and captures an overview plus selected file-owner drills using the combined renderer. Chromium paginates fixed 1,800px square PDF pages, keeping table rows together and repeating column headings. Oversized topology canvases continue through overlapping 1,720×1,000px partitions with 320px overlap, preserving the original graph geometry. Whole owner cards and labels appear in at least one partition; partial cards and labels are hidden in other partitions. Routes continue across tile boundaries. The endpoint/route index names their canonical owners and locates endpoint and route partitions; the manifest maps partitions to PDF/PNG pages. More pages increase reading burden and do not establish better review utility.

Capacity is at most 64 topology partitions and 128 PDF pages per logical sheet. Export refuses a diagram element that fits no whole tile, a capacity overflow, text below 12 pixels at reader scale, or a detail/index row split or clipped between pages. Selection, recipe and detail budgets do not change to fit. PyMuPDF rasterizes pages to PNGs with a maximum long edge of 2,000 pixels. This fits the observed Claude Code Read delivery: tall images were resized to 2,000 pixels high with aspect ratio retained; images within that envelope had no resize annotation. These square exports need no further delivery resize. Width-only overflow, further vision processing and other providers are unqualified. Geometry checks do not establish comprehension. The manifest reports logical sheets, partitions and PNG pages separately; overview-only measurement includes every overview page, and full-set measurement includes every page of every selected sheet.

Each page repeats scope, legend, endpoint/model/renderer identities, recipe, budget, owner omissions and the report's architecture-policy state. Recorded means the producer stored boundary rules; absent means it stored an empty list; not recorded means configuration is unknown. None certifies policy or turns static SCC/direction observations into violations. Signature witnesses are analyzer-printed excerpts, visibly marked as printed/inferred rather than declared source. Their repeated column heading warns that resolution gaps can produce incomplete `any`/`unknown` types. File/line references locate the declaration; they do not make the printed signature source text. Inspect captured source in the HTML for the declaration itself.

`manifest.json` schema 2 binds source/assets, canonical selection, accounting, full identities, sheet text, exact row-to-page placement, topology bounds and canonical membership per partition, declared capacity, PDFs and PNGs, with page text and reader-scale minimum font sizes. Selection and facts are reproducible; pixel equality is qualified by the recorded browser/platform/rasterizer. Keep the whole directory private. The HTML twin retains independent navigation and exact citations; use its own citations, since a regenerated renderer refuses older ones.

Recipe v3 greedily covers signal classes and source areas: each uncovered class or area earns one token. Classes are removal-dominant owners, prior consumers of removed contracts, new source owners, new external-import introducers, newly unresolved imports, new static SCCs, cross-file contracts and same-name candidates. Ties use the prior descending SCC/contract/candidate/changed-link/declaration-churn rank, then lexical path. These tokens describe coverage, not risk. All test/generated tags remain included; untagged does not mean product. The default drill budget remains 4 (configurable 0–20). The manifest identifies the complete eligible pool, omitted owners and class coverage.

The overview itemizes import targets with added relationships per changed area and model category (local-missing, unclassified, external), with before/after canonical import-link counts and representative importers. Each area/category prints at most 8 targets, ordered by new member count then name, with 2 importer witnesses each; the manifest retains all targets, members and endpoint sites. Unresolved shares include retained relationships and limit topology claims to resolved evidence plus explicit placeholders. Known external packages do not imply captured dependency bodies.

Drill diagrams show at most 4 changed top-level owners, ordered by removals, incoming changed-pair breadth and lexical identity. Omitted node identities and link membership remain accounted in the manifest; independent HTML topology is complete at the model's scope. Detail tables print at most 8 declaration/contract/SCC rows per section and 4 rows per candidate side. Removals precede other declaration and contract rows; contracts then use cross-file consumer breadth, declarations lexical identity. Signature excerpts elide a long common prefix to show the first difference. Complete signatures remain in the model. SCCs are file-level syntax evidence, not runtime failures. Same-name removals/additions remain candidates, never inferred moves or splits. Structural images do not establish correctness, test integrity or approval.

## Cite and reopen locally

In a standalone report or one opened with `archlens-serve`, use Investigation → Cite investigation, or Cite inspection in the evidence pane. Keep the downloaded citation JSON beside that exact report. After a fresh load, choose Investigation → Reopen citation and select the JSON. Nothing is placed in URLs, browser storage or a remote service. Citations contain private source identifiers and paths; keep them within the same private boundary as the report.

The citation binds the complete serialized model and renderer assets with separate SHA256 identities, rather than relying on a source fingerprint or version label. It restores the main view, canonical selection membership, hierarchy/filter/layout controls, camera, comparison scope/owner, history interval, and inspected evidence with its occurrence revision/site and pane scroll. Source availability is unchanged. Local disclosure expansion, list paging within evidence and the navigation trail are not retained. A citation saved in a served page reopens when the same report is served again, after its cited source loads; it does not open in that review's standalone HTML, whose renderer identity differs. Historical HTML without an identity cannot be cited as an exact report.

Reopening validates the whole citation before changing the investigation. Different model/renderer identities, invalid formats, missing IDs or changed canonical membership produce an explicit refusal. Use the cited HTML rather than migrating a citation onto a different projection or regenerated report. Unavailable source stays explicitly unavailable. The file limit is 32 MiB. Identity verifies equality, not authenticity, analysis completeness or owner acceptance.

Scope & help exposes recorded boundary policy separately from findings. New comparisons record the actual rules passed to the producer, including an empty rules list. Historical reports without that metadata say configuration was not recorded; zero findings do not establish that no rules were configured. This disclosure is not policy certification.

## Clustered versus hierarchical

The Map's Clustered layout arranges the visible frontier using repulsion, degree-normalized springs and rectangle collision resolution. Stronger distinct-source coupling influences spring strength. Hub normalization reduces domination by widely used utilities. Source ownership is retained in captions and breadcrumbs; expanded ancestor frames are not drawn in this mode.

Filters → Map layout → Hierarchy restores nested ELK containers. Both representations query the same canonical relationships and retain selection. A parent is a containment boundary, not an extra consumer. Expanding/refining a cut can move nodes. Switching a metric, family filter, selection or activity shading does not move them; resizing the viewport can recompute the layout. There is no live physics while reading.

Distances are not calibrated coupling measurements. Layout also depends on collisions, node sizes, viewport constraints and the graph as a whole. A close pair does not establish a safe interface; a distant pair does not prove weak runtime interaction. Dense graphs can still have crossing or partly shared routes. Selecting a connection emphasizes it and pins both endpoint labels in the detail pane; the matrix remains available for dense patterns. The view does not shrink native text to fit every node.

## Review entry points

**Connections** groups changed inter-module relationships, includes their retained context and displays new/removed/edited counts. Low-breadth additions (at most two added source declarations, or importing files when no declaration relationship exists) are ordered first. This is an inspectable attention rule, not a quality verdict.

**Contracts** includes new/removed exported or consumed declarations and changed signatures, plus types/interfaces. Consumers of contained members count too. These are indexed references, not proof of every runtime caller.

**Changed areas** partitions changed files by the same module ownership mapping. Markdown, JSON and unsupported types remain in the file inventory.

**Missing inputs** lists unresolved local and unclassified imports. Opening a target shows its source-backed import sites and candidate paths. It does not invent an implementation.

Next review group selects a group without needing its symbol name. Previous investigation restores the navigation state. Source opens in the existing temporary pane, not a new main screen. Close returns to the same map. The complete file and relationship complements stay accessible; guide entries cannot approve or hide changes.

## Import classification

Resolved captured source stays internal. The classifier checks TypeScript paths (one wildcard spanning path segments), captured workspace package names, baseUrl/inventory, declared dependency names and Node built-ins. Unresolved relative/aliased/local imports are Missing project inputs. Other bare imports without enough evidence are Unclassified imports. A missing dependency manifest can therefore make a real package unclassified, rather than silently asserting its origin.

This corrects origin labels, not source coverage. Missing project files still cannot contribute their implementation, incoming consumers or execution paths. Multiple tsconfig projects, custom bundler aliases and runtime loaders need additional configuration/support.

## Larger comparisons

The supplied large comparison uses complete authored corpora from ArchLens 0.1.0 and 0.7.0 archives: 187 inventoried paths, 174 changed, +17,213 / −222 lines. TS/JS/Python code accounts for +13,284 / −126. Installed dependencies, vendor engines, generated output and prior evidence are outside the stated corpus. Every included file has a hash in its provenance manifest.

It is not a sample project checkout, upstream PR, realistic independent team history or a benchmark of dynamic dispatch accuracy. The separate historical sample project pooling report remains a partial source capture (22 changed files complete, five tests patch-only, four contextual files, including a newly verified unchanged package manifest).

For a full local repository use the ordinary review CLI. `--history --structural-history` analyzes the selected first-parent interval without executing project code, fetching commits or uploading sources. The captured data and caches can contain private source.

## Development references

- TypeScript path mapping: https://www.typescriptlang.org/docs/handbook/modules/reference.html#paths
- Degree-normalized spring principle: https://d3js.org/d3-force/link
- Compound routing alternative: https://eclipse.dev/elk/reference/algorithms/org-eclipse-elk-layered.html

The solver is native TypeScript; D3 is not a new runtime dependency. These references document mechanisms, not a usability validation.
