# One capture for several v1 queries

Agents use ArchLens to write explanations of a project or a change that are tied to the code and checked against it, so people and agents can judge it; automatic diffs are one input, not the product.

## Private exchange with the native binary

`archlens query --batch -` reads one UTF-8 JSON document from stdin through EOF.
`archlens query --batch @batch.json` reads the same document from a regular file.
Apply the existing 1 MiB cap to the whole input. Reject repeated or mixed options.
Use the existing CLI error path (stderr, status 1, no partial answers).
Reject unknown envelope, capture and question keys, blank strings, empty questions,
duplicate IDs, a different version or build and invalid recipes before capture.
Build is the exact ARCHLENS_SOURCE_SHA256 embedded by cli/build.rs.
Include a line `Batch build <hash>` in query help for authors and installation scripts.
Capture needs repo and head. Optional base, inputs and integer historyLimit (1..10000,
default 200) mean the same as the single query flags. Optional `capture.project` selects
a captured TypeScript configuration by repository-relative path. Omit it for the default.
Each question needs id and query. Accept optional use "search" only. Query is existing v1.
Return one compact JSON line in request order. Snapshot is the resolved Git head.
Example for a repository with one listed file and a glob that matches nothing (illustrative hashes)

```json
{"version":"batch-1","build":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","capture":{"repo":".","head":"HEAD"},"questions":[{"id":"none","query":{"v":1,"steps":[["repositoryFiles","absent.ts"]]}},{"id":"zero","query":{"v":1,"steps":[["repositoryFiles"],["limit",0]]}}]}
```

```json
{"version":"batch-1","build":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","snapshot":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","plan":"inventory","results":[{"id":"none","counts":[0],"items":[],"limits":[],"unmeasured":[]},{"id":"zero","counts":[1,0],"items":[],"limits":[],"unmeasured":[]}],"errors":[],"exit":0}
```

Counts are the number of surviving items after each step, including zeros.
With default configuration each answer after removing id and counts equals the single QueryResult, including all
existing item fields, locations, limits and unmeasured IDs. No extra source or graph dump.
Limits and unmeasured entries are gaps, even when there are zero results. Keep them intact.
Plan names the requested collection mode, inventory, imports, values or full. The values
plan adds targeted TypeScript compiler reads to the import graph. For Rust it parses
only the requested files when every question is `files('path.rs').listEntries({ rust: 'mod' })`
with a literal file path or a standalone `repositoryFiles` query. Rust globs, additional
steps, mixed language questions or explicit capture inputs require full collection for
Rust values. Uncaptured entries remain visible on narrow plans.
When `plan` is `"full"`, `planReason` explains why. The engine returns evidence and leaves
verdicts to the caller.

## Installed package entry point

When installed with its platform binary package, import from `<package>/query` (`query`, `fromJSON`, `run`, `rule` and their types) or run `archlens-query --batch -|@file` directly without setting `ARCHLENS_ENGINE=rust`. `run(capture, questions)` omits `{ binary, build }` by default: it resolves the installed binary via `resolveBinary('query')` and reads and caches `Batch build <sha256>` from `query --help`. Passing `{ binary, build }` explicitly continues to work, including when `clients/query/` is copied outside `node_modules` for Node type stripping. If the platform binary is missing, `run` and `archlens-query` report which package to install or to set `ARCHLENS_BINARY`.

## Restrict imports between folders

Save this as `boundary.mts` beside the client outside node_modules. The `links` step
returns one item for each resolved import or re-export occurrence, including type-only
and external links. `location` is the source site, `name` is the source specifier, and
`attrs` has `target: string | null`, `external: boolean`, `typeOnly: boolean` and
`namesOnlyTypes: boolean`. The last flag describes the syntax. For a runtime boundary,
use `typeOnly: false` and keep the gaps. Unknown emit settings can leave a named
gap even when the target is known.
An external link has a null target. Unresolved sites stay in `limits` as import gaps.
Captured workspace dependency declarations and, for erased imports, npm registry
type entries can establish this boundary after checking local mappings.
An inferred source link has `certainty: "inferred"` and `attrs.inferredFrom` of
`outDir`, `exports/outDir`, `css-wrapper` or a served path described below.
Cycle witnesses using these links also have inferred certainty and retain
`inferredFrom` on the corresponding sites.
Both `links()` and `cycles({details: true})` report each import gap's source location,
including its column, whether it is type-only, its specifier, and its reason. For a
computed import, the specifier is the source expression. `outside-package` means the
resolver already ruled out a local alias or path mapping.
TypeScript import rules need a captured `tsconfig.json` or `capture.project` selecting
a captured config. Without either, the result is `unknown`.

```ts
import { query } from './builder.mjs';
import { rule, run, type Answer } from './run.mjs';

const [binary, build, repo, head] = process.argv.slice(2);
if (!binary || !build || !repo || !head) throw new Error('Supply BINARY BUILD REPO HEAD');
const source = 'src/a';
const forbidden = 'src/b';
const under = (file: string, folder: string) => file === folder || file.startsWith(`${folder}/`);
const { results } = await run({ repo, head }, [
    { id: 'links', query: query().files([`${source}/**/*.ts`, `${source}/**/*.tsx`]).links() },
], { binary, build });
const pointsIntoB = (item: Answer['items'][number]) => {
    const target = item.attrs?.target;
    return under(item.location.file, source) && typeof target === 'string' && under(target, forbidden);
};
const offending = results[0].items.filter(pointsIntoB);
const { status, repair, setAside } = rule(results, answers => answers[0].items.some(pointsIntoB),
    'Code in src/a may not import src/b.', 'Move the shared code behind an allowed module.');
const places = offending.map(item => item.location);
console.log(JSON.stringify({ status, repair, setAside, places }));
```

## Find import cycles and apply a rule

Save this as `circles.mts` beside the client outside node_modules. Run
`node circles.mts BINARY BUILD REPO HEAD` with a trusted binary and its build hash.

```ts
import { query } from './builder.mjs';
import { rule, run } from './run.mjs';

const [binary, build, repo, head] = process.argv.slice(2);
if (!binary || !build || !repo || !head) throw new Error('Supply BINARY BUILD REPO HEAD');
const { results } = await run({ repo, head }, [{
    id: 'circles', query: query().files(['**/*.ts', '**/*.tsx']).cycles({ details: true, self: true }),
}], { binary, build });
const cycles = results[0].items;
const { status, repair, setAside } = rule(results, answers => answers.some(a => a.items.length > 0),
    'Circular imports can make initialization depend on load order.',
    'Move shared definitions into a module both sides can import.',
    [],
    gap => gap.reason === 'outside-package' ? 'Only imports inside this project count.' : undefined);
const places = cycles.map(item => ({ location: item.location, path: item.attrs?.path }));
console.log(JSON.stringify({ status, repair, setAside, places }));
```

Pass the query recipe as JSON to `report facts --query` at the same revision.
If you set `capture.project`, pass that path to `--project` too.
The `cycles` step follows runtime imports and re-exports between selected modules.
Optional `owners` and `groups` map every selected file path to a nonblank label.
Search stays within each owner and groups files before finding cycles. By default
each file is a vertex. Set `self: true` to include a file importing itself.
Each cyclic component gives one row with its owner, members, shortest closed path
and all import sites for each hop in `attrs`.

With `details: true`, cycle import gaps include the same source `location`, `typeOnly`,
`specifier`, and `reason` fields as `links()`. Whole-clause `import type` and `export type`
never participate. With `verbatimModuleSyntax`, an import or re-export naming only
inline types has `namesOnlyTypes: true` and `typeOnly: false` in `links()`. It also
appears in `imports({ typeOnly: false })`.
`require.resolve()`, `import.meta.resolve()` and standalone `new URL()` only resolve addresses, so they add no edges.

For `createRequire(new URL('../lib/', import.meta.url))`, a relative load starts
in `../lib/`. A relative base such as `../lib/stub.js` uses the same directory.
Computed bases remain gaps. A worker can use a single-use local URL constant or
a literal passed to a helper like `p => new URL(p, import.meta.url)`.
For root-relative worker and dynamic import paths, a captured
Rsbuild `server.publicDir.name` can identify the served directory. The link records
`publicDir` for a captured file or `publicDir/copy` for a copied file without imports.
`publicDir/heredoc` and `publicDir/wasm-bindgen` identify generated output paths.
When the output body is missing, cycle queries retain a `not-collected`
limit for its dependencies even when the caller's direct link is known.
ArchLens reads the configuration and build scripts without executing them.

`rule` keeps all answers and accepts optional project gaps followed by a `setAside` callback.
The callback sees detailed import gaps and located value-export and list-entry gaps. Returning a nonblank reason
records that project decision in `setAside`, grouped with a count. `undefined` or a blank
reason leaves the gap unknown. Every other limit, unmeasured entry, and project gap remains
unknown. A true decision gives `violation`. Otherwise the result is `clean` only when no
unresolved evidence remains.

## Include plain JSX tags

`sites({ kind: 'jsx' })` selects component uses. Add `includeIntrinsic: true`
to include tags such as `<div>` when checking where JSX appears.

## Register each exported value once

Use this after the same imports and argument checks as in boundary.mts. Both steps
follow an opening `files` selection. Use one question per type and one per list.

```ts
const { results } = await run({ repo, head }, [
    { id: 'values', query: query().files('rules/**/*.ts').valueExports({ file: 'types.ts', name: 'Check' }) },
    { id: 'list', query: query().files('registry.ts').listEntries('checks') },
], { binary, build });
const [values, list] = results;
const complete = (a: Answer) => !a.limits.length && !a.unmeasured.length;
const expected = new Map(values.items.flatMap(({ attrs }) =>
    attrs?.identity && attrs.match && !['other', 'unknown'].includes(attrs.match)
        ? [[attrs.identity, attrs.declaration] as const] : []));
const seen = new Set<string>();
const hits = [];
for (const { attrs, location } of list.items) {
    const id = attrs?.identity;
    if (!id) continue;
    if (seen.has(id)) hits.push({ location, repair: 'Remove duplicate' });
    else if (!expected.has(id) && complete(values)) hits.push({ location, repair: 'Remove extra' });
    seen.add(id);
}
if (complete(list)) for (const [id, location] of expected)
    if (!seen.has(id)) hits.push({ location, repair: 'Register missing value' });
const result = rule(results, () => hits.length > 0, 'Every check must run once.', 'Update checks.');
console.log(JSON.stringify({ hits, result }));
```

`valueExports` takes the exact project-relative file and exported name of the type.
Each `value-export` has its public name and export location. `attrs.match` distinguishes
an explicit `annotation` or `satisfies` naming the type symbol from an assignable
`inferred` value, a definite `other` or an `unknown`. The example counts structural
matches. Projects requiring explicit declarations can report inferred matches separately.

Explicit matches follow non-generic type aliases even when a value shares the name.
When a captured alias depends on missing types, a `const` initialized directly with
an object literal can still establish `other` if the compiler rejects assignment
and the literal lacks a required property declared on the target. Spreads,
computed keys, casts and union-valued expressions cannot establish that omission.
For an unknown value, `reason` is `missing-type-input` when a direct reference or
alias leads to a missing import. Then `specifier` names the module and `targetFile`
names the importer. An unresolved type name gives `unresolved-type` with the name
in `specifier`. Untraced cases give `unknown-type`.

`listEntries` reads one top-level variable per selected file. It reads array elements
and object or Record properties in source order, including shorthand. Parentheses,
assertions, satisfies and the standard Object.freeze can wrap the literal. Each
`list-entry` gives the source expression, use location, zero-based position in
`attrs.index` and static object key in `attrs.key` when known.

Spreads of matching array or object literals expand in place, including through
const aliases and imports. Repeats and colliding keys keep separate positions
before merging. For contributed rows, `location` points to the outer spread,
`attrs.entry` to the original element or property and `attrs.spreads` lists each
spread's `location` from outermost to innermost. A named source also carries the
original binding's `name` and `declaration` there. A key like `red: make()` is
visible even when the call result has no known value identity and leaves a gap.
This describes initializers only. Computed keys, unresolved spreads, cycles and
expansions beyond the reader's work or depth budget leave gaps. Each unresolved
spread keeps one position, so subsequent indices count reported entries.

Resolved rows on both sides carry `attrs.declaration` and an opaque `attrs.identity`
for the defining declaration within this capture. Imports and re-exports can change
names without changing identity. An unreadable type, ambiguous list, unresolved
slot or possibly overwritten key leaves a gap. Slots without an identity still have
a position. A missing file selection also blocks clean. The example checks absence
only against a complete opposite answer and keeps known repeats even beside gaps.
Project reasons remain visible in the result. ArchLens does not verify those decisions.

## Check Rust module declarations against files

`listEntries({ rust: 'mod' })` returns one `list-entry` per readable top-level external
`mod` declaration, in source order, including repeats. Inline and nested modules are
excluded. Each row has the module identifier in `name` (`mod r#type;` gives `type`)
and its zero-based position among external declarations in `attrs.index`. Only a
relative string literal without backslashes in `#[path]` supplies `attrs.key`.
Rust rows have no TypeScript `attrs.identity`.
Without a `crate` or `kind` filter, this query reads matching captured Rust files
even when no crate root reaches them. Those filters require the module graph.

Choose a `repositoryFiles` glob that covers the registry's paths. This example checks
direct siblings. It maps plain names to sibling `.rs` files only for a `mod.rs` registry
and resolves literal paths relative to the registry.

```ts
import { posix } from 'node:path';
import { query } from './builder.mjs';
import { rule, run, type Answer } from './run.mjs';

const [binary, build, repo, head] = process.argv.slice(2);
if (!binary || !build || !repo || !head) throw new Error('Supply BINARY BUILD REPO HEAD');
const directory = 'src/feature/';
const registry = `${directory}mod.rs`;
const { results } = await run({ repo, head }, [
    { id: 'files', query: query().repositoryFiles(`${directory}*.rs`) },
    { id: 'modules', query: query().files(registry).listEntries({ rust: 'mod' }) },
], { binary, build });
const [files, modules] = results;
const complete = (answer: Answer) => !answer.limits.length && !answer.unmeasured.length;
const expected = new Set(files.items.map(item => item.location.file).filter(file => file !== registry));
const seen = new Set<string>(), hits: string[] = [], gaps: string[] = [];
if (!expected.size) gaps.push('No files in the selected inventory');
if (modules.counts[0] !== 1) gaps.push('Expected one registry file');
for (const { attrs, name, location } of modules.items) {
    const key = typeof attrs?.key === 'string' ? posix.join(posix.dirname(registry), attrs.key)
        : posix.basename(registry) === 'mod.rs' && typeof name === 'string'
            ? posix.join(posix.dirname(registry), `${name}.rs`) : undefined;
    if (!key) { gaps.push(`Unmapped declaration at ${location.file}:${location.line}`); continue; }
    if (seen.has(key)) hits.push(`Duplicate ${key} at ${location.file}:${location.line}`);
    else if (complete(files) && expected.size && !expected.has(key)) hits.push(`Extra ${key} at ${location.file}:${location.line}`);
    seen.add(key);
}
if (complete(files) && complete(modules) && !gaps.length) for (const file of expected)
    if (!seen.has(file)) hits.push(`Missing declaration for ${file}`);
const result = rule(results, () => hits.length > 0,
    'Every Rust file has one module declaration.', 'Update the module registry.', gaps);
console.log(JSON.stringify({ hits, gaps, result }));
```

Repeated resolved paths remain violations even when another slot has a gap. Report an
extra only against a complete file inventory, and report a missing declaration only
when the module answer is complete and no other gaps remain. Empty inventories and
unmapped declarations stay gaps.

With `src/feature/alpha.rs` in the inventory and an empty `mod.rs`, complete answers
give `modules.counts` of `[1, 0]`. The rule returns `violation` with
`Missing declaration for src/feature/alpha.rs`. If `mod.rs` is missing,
`modules.counts[0]` is zero and the rule returns `unknown`.

`listEntries({ rust: 'mod' })` reads captured Rust syntax only. It does not evaluate
`cfg` or `cfg_attr`, expand macros, or compute paths. Those uncertain declarations and
parse errors remain located `list-entry` limits and prevent a clean result.

## Original interfaces and exclusive ownership

Rust paths below start at crates/archlens-<package>/src. Use edition 2024.
Maximum 400 code lines per file and 120 per function. No dependency changes.
Each lane owns its tests. The integrator owns module exports in query/{lib,query}.rs,
cli/query.rs (reuse request cap), package.json and scripts/check-pack.cjs (ship the client),
tests/query-client.test.cjs (fast/full discovery), this contract, final formatting and commits.

### Execution lane

Own cli/commands/query.rs, cli/commands/query/batch.rs and query/batch/*.rs under
cli/commands, plus query/query/{batch,evaluate,recipe,surface}.rs and query/query/steps/
{files,imports,imported_by,reachable,limit}.rs for checked operation capabilities.
Register a child module batch in cli/commands/query.rs. Keep single execution unchanged.
Query defines pub struct BatchStore<'a> wrapping private Store<'a>, new(&'a Engine) -> Self
and run(&self, query: &Value) -> Result<(QueryResult, Vec<usize>), QueryError>.
Call parse_query, evaluate and reuse trace counts. Each evaluation starts a fresh RunState.
Query also exports pub fn imports_only(families: &[Family], query: &Value) -> Result<bool, QueryError>.
Allow only checked files → imports/importedBy/reachable/cycles chains, optionally limit.
Allow only literal script suffix globs on opening files, no crate selection.
Uncertain, semantic or evidence-dependent code demand selects full.
Integrator exports BatchStore and imports_only from query::batch via query and crate root.

Validate with evidence::families(), files_only and requested_families before Demand::for_queries.
Match query_snapshot's inventory test per question, including the inputs and demand.code guards.
Use read_review_git once per needed side, to_engine_snapshot once for head, shared guarded inputs,
git_history and git_changes at most once each, requested if any individual question needs them.
Pass history and changes only to views that would receive them alone.
Use with_report_compiler once and code_outputs(None, &compiler, Some(&options)) once
for all code questions. If all code questions qualify, first call compiler.imports_only().
Keep enabled_parsers and provider order intact. Group by inventory vs code and effective
evidence demand. Use open_engine and one BatchStore per distinct view, restoring order.
Avoid cloning code on the common single-view path. Never expose sibling extensions.
Emit optional phase timestamps on stderr only if ARCHLENS_BATCH_TIMINGS=1.
Use elapsed microseconds from batch entry, lines "batch <phase> <us>" for start (0),
capture (after Git/inputs), collect (after code), write (before stdout), end (after flush).
Test classifier refusals, repeated evaluation, exact counts and fresh diagnostics.

### Reader lane

Own report/ts_scope.rs, lang-ts/graph/typescript.rs, lang-ts/graph/typescript/{collect,import_scan}.rs,
lang-ts/graph/typescript/{tests.rs,tests/imports_only.rs}, lang-ts/ts_evidence.rs and
lang-ts/ts_evidence/{collect,graph,import_scan}.rs.
Add ReportCompiler<'a>::imports_only(self) -> Self (public). Leave existing provider()
defaults and unavailable states intact. Only narrow the TS provider for that opt-in.
Use the same TsSession, ordered roots, import-specific index and collect_modules for the locked
parser, shadowed requires, ambient/mode resolution and exact module observations.
Skip unrelated semantic queries, declarations and literals. Share module entities,
syntax, imports, out_of_scope and provider diagnostics. Advertise only collected families.
When snapshot limits include directories, links or script sources, use full collection.
Even an empty opening selection can depend on uncaptured symbol targets.
Tests compare full/fast raw sites as multisets and projected edges, IDs and gaps.
Cover edited and removed links, mixed clauses, shadowed require, computed target,
workspace member resolution, reference limits and fallback. Include an opt-in comparison
for both speed captures using captured inputs, without reading live project code in production.

### Client and proof lane

Own clients/query/{builder,run}.{mjs,d.mts}, example.mjs, example.mts and client.test.mjs
in that directory, plus cli package tests/batch/main.rs.
query() and fromJSON(recipe) produce immutable builders with toJSON(), fluent v1 steps.
run(capture, questions, {binary,build}) returns a Promise of the reply. Each {id,query}
takes a builder or v1 recipe. Use one explicit trusted native executable, no shell.
Reject failed, truncated or mismatched version/build/status/IDs/counts and missing gap fields.
Ship runnable JS and erasable TS examples taking binary, build, repo and head as arguments.
Copy the shipped clients/query directory outside node_modules before running the TypeScript
example with Node type stripping. Keep runtime, declarations and examples together around 250 lines. Fake binary Node tests
exercise the boundary. Native CLI tests compare both transports with singles, mixed,
reversed and repeated questions, repository IDs, head-file joins, broad extensions,
missing evidence, import gaps, semantic fallback, invalid envelopes and version mismatch.
The integrator supplies a private timing and installed example driver.
