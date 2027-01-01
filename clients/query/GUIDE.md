# Query client guide (0.5.4)

Use `run(capture, questions)` with `query()` from `@SCOPE/archlens/query`. The reply has a `results` array in question order. Each result is an `Answer` with `id`, `counts`, `items`, `limits`, and `unmeasured`. Each item retains its `kind`, `provider`, `subkind`, location, name, and attributes. `counts` records survivors after each query step, so the count before a later `limit` remains visible.

Rust returns facts and gaps; caller code decides. Missing or unmeasured data stays absent, or is `null` where the contract says so, with a `limits` entry. Capture inputs are explicit and lazy: activity, coverage, and tables load only when requested.

```js
import { query, run } from '@SCOPE/archlens/query';
const repo = '/path/to/repo';
const base = '1111111111111111111111111111111111111111';
const head = '2222222222222222222222222222222222222222';
```

## 1. History for all files in a period

```js
const { results: [activity, commits] } = await run(
    { repo, head, base, historyLimit: 200, historyMode: 'landings' }, // or 'direct'
    [
        { id: 'activity', query: query().extensions({ kind: 'git-file-activity' }) },
        { id: 'commits', query: query().extensions({ kind: 'git-commit' }) },
    ],
);
// Or attach activity to selected files:
query().files('src/**/*.ts').attach({ kind: 'git-file-activity', as: 'period' });
```

```json
{
  "id": "activity",
  "counts": [1],
  "items": [{
    "id": "git-file-activity:src/render/frame.rs", "kind": "extension", "provider": "git-activity",
    "subkind": "git-file-activity", "name": "src/render/frame.rs",
    "location": { "file": "src/render/frame.rs", "line": 1, "column": 1 },
    "attrs": { "commits": 14, "pathCommits": 9, "added": 437, "deleted": 74,
      "firstChange": "2026-12-25T07:38:30Z", "lastChange": "2026-12-30T14:30:42Z",
      "evidence": [{ "id": "3333333333333333333333333333333333333333", "title": "Clamp viewport",
        "authorDate": "2026-12-30T14:12:00Z", "commitDate": "2026-12-30T14:30:42Z" }] }
  }],
  "limits": [], "unmeasured": []
}
```

- `base` is exclusive and `head` inclusive. `historyLimit` defaults to `200` and must be an integer from `1` through `10000`; `0`, negative values, and values above `10000` reject the request before capture. `'landings'` walks first-parent commits; `'direct'` walks non-merge commits against each real parent.
- `firstChange` and `lastChange` use committer times. `evidence` holds up to 10 recent commits with author and commit dates. `pathCommits` counts the current pathname only; detected renames share one identity without counting deleted paths as second files.
- Commit rows have `kind: "extension"`, `provider: "git-activity"`, and `subkind: "git-commit"`. Their `id` is `git-commit:<full-sha>`, `name` is the full SHA, and attributes contain `title`, `authorDate`, and `commitDate`.
- Binary line counts are omitted with a gap. Missing or truncated history and undetected moves stay explicit in `limits`.
- Action: read recent `evidence` commits before editing frequently changed files to separate growth from repeated fixes.

## 2. Files that change together

```js
const { results: [pairs] } = await run(
    { repo, head, base, historyLimit: 200, maxCommitFiles: 50 }, // positive int, default 50
    [{ id: 'pairs', query: query().extensions({ kind: 'git-file-pair' })
        .orderBy({ attr: 'common', direction: 'desc' }).limit(20) }],
);
```

```json
{
  "id": "pairs", "counts": [42, 42, 20], "limits": [], "unmeasured": [],
  "items": [{
    "id": "git-pairs:19:src/render/frame.rs:src/render/shader.rs", "kind": "extension", "provider": "git-pairs", "subkind": "git-file-pair",
    "name": "src/render/frame.rs <-> src/render/shader.rs", "location": { "file": "src/render/frame.rs", "line": 1, "column": 1 },
    "attrs": { "left": "src/render/frame.rs", "right": "src/render/shader.rs", "common": 6,
      "leftCommits": 8, "rightCommits": 7, "leftShare": 0.75, "rightShare": 0.8571, "linked": false }
  }]
}
```

- Commits touching strictly more than `maxCommitFiles` files are excluded before both `common` and own counts. `left` and `right` are canonical paths; shares are in `0..1`.
- `linked` is `true` for a measured direct import either way, `false` only when imports are completely measured on both sides, and `null` with a `limits` gap otherwise.
- Action: inspect `linked: false` pairs with high shares for hidden shared contracts or duplicated fixtures; treat `linked: null` as unknown.

## 3. Own data as JSON tables

```js
const tables = [
    { name: 'render-times', key: 'file', revision: head, date: '2026-12-30', origin: 'bench-run',
      rows: [{ key: 'src/render/frame.rs', values: { frameMs: 4.2 } }] },
    { name: 'redone-notes', key: 'file', revision: head, date: '2026-12-30', origin: 'team-log',
      rows: [{ key: 'src/render/frame.rs', values: { cause: 'missing-clamp', rounds: 2 } },
             { key: 'src/render/shader.rs', values: { cause: 'missing-clamp', rounds: 1 } }] },
    { name: 'commit-notes', key: 'commit', revision: head, date: '2026-12-30', origin: 'review-log',
      rows: [{ key: '3333333333333333333333333333333333333333', values: { topic: 'viewport' } }] },
];
const { results: [noteRows, joined] } = await run({ repo, head, base, tables }, [
    { id: 'notes', query: query().extensions({ kind: 'table-by-file', name: 'redone-notes' }) },
    { id: 'joined', query: query().files('src/render/*.rs')
        .attach({ kind: 'table-by-file', table: 'render-times', as: 'perf' })
        .attach({ kind: 'table-by-file', table: 'redone-notes', as: 'notes' }) },
]);
```

```json
{
  "id": "notes", "counts": [2], "limits": [], "unmeasured": [],
  "items": [
    { "id": "data-table:table-by-file:0:0", "kind": "extension", "provider": "data-table",
      "subkind": "table-by-file", "name": "redone-notes", "location": { "file": "src/render/frame.rs" },
      "attrs": { "key": "src/render/frame.rs", "cause": "missing-clamp", "rounds": 2,
        "origin": "team-log", "date": "2026-12-30", "revision": "2222222222222222222222222222222222222222" } },
    { "id": "data-table:table-by-file:0:1", "kind": "extension", "provider": "data-table",
      "subkind": "table-by-file", "name": "redone-notes", "location": { "file": "src/render/shader.rs" },
      "attrs": { "key": "src/render/shader.rs", "cause": "missing-clamp", "rounds": 1,
        "origin": "team-log", "date": "2026-12-30", "revision": "2222222222222222222222222222222222222222" } }
  ]
}
```

- File keys are exact captured paths; symbol keys are declaration IDs; commit keys are full SHAs. Select a table by `name` for `extensions`, or by `table` and `as` for repeatable `attach`. Commit rows can attach to `git-commit` items.
- Scalar row values flatten into `attrs` with `origin`, `date`, `revision`, and `key`. `joinKey` and metadata names are reserved. Nothing in a table is executed.
- Bad or unknown keys, duplicates, revision mismatches, and collisions emit named `limits`; invalid rows do not silently win. Unknown keys can remain visible as unlinked table rows.
- Action: group `noteRows.items` by `attrs.cause` in caller code to list causes appearing twice and their files, or read `perf` and `notes` together on `joined`.

## 4. Test coverage (Rust `llvm-cov` and Jest/Istanbul)

```js
const { results: [rustCov, jsCov] } = await run(
    { repo, head,
      llvmCov: { path: '/tmp/llvm-cov.json', root: repo, revision: head },
      jest: { path: '/tmp/coverage-final.json', root: repo, revision: head } },
    [ { id: 'rust', query: query().extensions({ kind: 'llvm-by-function' }) },
      { id: 'js', query: query().extensions({ kind: 'jest-by-function' }) } ],
); // Both kinds also work with .attach({ kind: '...', as: 'coverage' }).
```

```json
{
  "id": "rust", "counts": [1], "limits": [], "unmeasured": [],
  "items": [{ "id": "llvm-by-function:<declaration-id>", "kind": "extension", "provider": "coverage",
    "subkind": "llvm-by-function", "name": "clamp_viewport",
    "location": { "file": "src/render/frame.rs", "line": 42, "column": 1 }, "attrs": { "hits": 7 } }]
}
```

- `attrs.hits` is a nonnegative integer on matched declarations. The item’s `location` and `name` identify the function. Jest/Istanbul paths are absolute and must resolve under caller `root`; Rust reads an `llvm-cov` JSON export.
- Outside-root paths, missing files, revision mismatch, ambiguous declarations, and malformed JSON emit named `limits` entries. Unmatched rows omit `hits`; never treat a gap as zero.
- Action: inspect `hits === 0` functions only when no matching gap exists; ask whether the function needs a behavior test or has become dead code.

## 5. Find existing code and external JSX

```js
const { results: [matches, extJsx] } = await run({ repo, head }, [
    { id: 'search', query: query().extensions({ kind: 'export-index' }).text(['rate', 'perhour']).limit(10) },
    { id: 'extJsx', query: query().extensions({ kind: 'external-jsx' }) },
]);
```

```json
{
  "id": "search", "counts": [2, 2, 2], "limits": [], "unmeasured": [],
  "items": [
    { "id": "export-discovery:<declaration-id-1>", "kind": "extension", "provider": "export-discovery",
      "subkind": "export-index", "name": "formatRate", "location": { "file": "src/ui/formatRate.ts", "line": 18 },
      "attrs": { "signature": "export function formatRate(value: number): string", "doc": "Format a per-hour rate.",
        "usingFiles": 6, "joinKey": "<declaration-id-1>" } },
    { "id": "export-discovery:<declaration-id-2>", "kind": "extension", "provider": "export-discovery",
      "subkind": "export-index", "name": "rateWithoutDocs", "location": { "file": "src/ui/formatRate.ts", "line": 26 },
      "attrs": { "signature": "export function rateWithoutDocs(): void", "usingFiles": 0,
        "joinKey": "<declaration-id-2>" } }
  ]
}
```

An external JSX answer uses the same `Answer` envelope. Its item has `kind: "extension"`, `provider: "export-discovery"`, and `subkind: "external-jsx"`; `name` is the component selected by the compiler, `attrs.package` comes from its compiler target and uses the unique matching import subpath when available, `attrs.component` is the enclosing component, and `location` is the JSX site. The compiler relation supplies `targetName` and `targetFile`; rows keep the JSX site location.

```json
{
  "id": "external", "counts": [1], "limits": [], "unmeasured": [],
  "items": [{ "id": "export-discovery:<jsx-site-id>", "kind": "extension", "provider": "export-discovery",
    "subkind": "external-jsx", "name": "Badge", "certainty": "compiler", "location": { "file": "src/ui/panel.tsx", "line": 24, "column": 7 },
    "attrs": { "joinKey": "<jsx-site-id>", "package": "@example/ui", "component": "Panel" } }]
}
```

Unresolved or ambiguous targets stay in `limits`.

- `text` matches case-insensitive literal substrings (OR) on `name`, `attrs.signature`, and `attrs.doc`; this is words-only matching, with no meaning search.
- Ranking is exact name, part of name, signature, then doc. Within a tier: higher `usingFiles` first, unknown last, then file, line, and ID. The count for the text step remains visible before a later `limit` step.
- `export-index` covers TypeScript and Rust. `doc` contains the first comment line and is omitted entirely when no doc comment exists. `usingFiles` counts distinct consumer files, including users reached through re-export barrels and excluding barrel-only intermediaries; it is omitted with a gap when usage relations are incomplete.
- Action: search `export-index` before writing a helper; use `external-jsx` to see which external components a wrapper renders.

## 6. TypeScript module `lineCount`

```js
const { results: [modules] } = await run({ repo, head }, [
    { id: 'tsLines', query: query().files('src/**/*.ts') },
]);
```

```json
{
  "id": "tsLines", "counts": [1], "limits": [], "unmeasured": [],
  "items": [{ "id": "typescript:module:src/ui/formatRate.ts#<module>@1:1", "kind": "module", "provider": "typescript",
    "subkind": "production", "name": "formatRate.ts", "location": { "file": "src/ui/formatRate.ts", "line": 1, "column": 1 },
    "attrs": { "lineCount": 84 } }]
}
```

- `lineCount` follows Rust semantics: newline count plus one for non-empty source without a trailing newline. It is omitted when source text is missing, never `0`.
- Action: combine `lineCount` with history or `usingFiles` in caller code to tell small helpers from large modules before scoping changes.

## 7. Start with tags in an hour

Comment-only code tags link TypeScript/JS, Rust, and WGSL code to a narrow topic vocabulary and your live project map without runtime cost when unrequested.

### 1. Tag comment syntax

Write one tag per comment line (or inside a block comment) with no trailing prose:

```ts
// @topic clamping
// @feature viewport-bounds
export function clampViewport(value: number): number { return value; }

// Multiple values on one line:
// @topic [clamping, range]
```

- Supported languages: TypeScript/TSX/JS (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`), Rust (`.rs`), and WGSL (`.wgsl`).
- **File-level tag:** top-of-file comment separated by a blank line from code, placed directly before `import`/`use`/`mod`/`package`/`enable`/`diagnostic`, or a Rust `//!` inner doc comment.
- **Declaration/member tag:** comment block directly above the target with no blank line in between (decorators, `#[...]` attributes, WGSL attributes, and modifier lines may sit between).
- Other `@` words such as JSDoc `@param`, `@returns`, `@deprecated`, or WGSL `@vertex`/`@group` are ignored.

### 2. Set up `.archlens/tags.yaml`

Keep 15–60 narrow, reusable topic slugs (`^[a-z0-9][a-z0-9-]*$`). Read feature IDs live from `.archlens/project-map/*.yaml` (both `tagsFile` and `mapDir` accept any project-specific path, relative to the repository or absolute; a path you name must exist, only the default may be absent, and a map id defined twice makes the status `unknown`) — never copy feature IDs or descriptions into `tags.yaml`:

```yaml
version: 1
topics:
  - id: clamping
    description: Clamp numeric values to minimum and maximum bounds.
    aliases: [bounds, saturate]
    example: src/math.ts#clampViewport
```

Optional custom dimensions go under `dimensions:`; reserved names (`feature`, `topic`, `features`, `topics`, `fileFeatures`, `fileTopics`, `tagCount`, `taggedDeclarations`, `language`, `joinKey`) are rejected.

### 3. Query tags

```js
import { loadTagRegistry, query, queryTags, suggestNearestTags, run } from '@SCOPE/archlens/query';

const registry = loadTagRegistry({ repo });
const view = await queryTags({ repo, head }, registry);
view.list('topic'); // counts & files per registered tag
view.places('topic', 'clamping'); // every occurrence
view.forPlace('src/math.ts', 'clampViewport'); // tags at one file/symbol
suggestNearestTags(registry, 'topic', 'clamp'); // nearest registered slugs

// Or query raw extension items directly:
const { results: [tags] } = await run({ repo, head }, [
    { id: 'tags', query: query().extensions({ kind: 'code-tag' }) },
]);
```

### 4. Run the project rules

```js
import { checkTagRules } from '@SCOPE/archlens/query';

const report = await checkTagRules({
    repo,
    head,
    base,
    rules: { unknownValues: true, requireTags: true, duplicateHint: false },
});
```

```sh
node scripts/check-tags.cjs [--base <ref>] [--head <ref>] [--all] [--no-hints] [--require-binary] [--strict-gaps]
```

- **Part 1 (blocking):** flags unknown `@topic`/custom tag values (with nearest suggestions) and dangling `@feature` tags missing from `.archlens/project-map/*.yaml`.
- **Part 2 (blocking):** flags new exported functions/components/classes lacking `@topic`, and new or `done` non-process map features with zero `@feature` placements.
- **Part 3 (non-blocking hint, opt-in):** compares newly added callables (exported or private) sharing `@topic` tags against existing same-language callables, ranked by `usingFiles`. Library `duplicateHint` defaults to `false`; set it to `true` to opt in. `scripts/check-tags.cjs` enables hints unless passed `--no-hints`, while `pnpm run check:tags` explicitly passes `--no-hints` and keeps hints off. Run the script without that flag for reuse nudges.
- If the native binary is absent, `scripts/check-tags.cjs` prints `NOT RUN` and exits `0` (pass `--require-binary` in CI to fail instead). If `.archlens/tags.yaml` is absent, it prints `SKIP` and exits `0`.

### 5. Analyze feature removal

```js
import { analyzeFeatureRemoval, formatFeatureRemoval } from '@SCOPE/archlens/query';

const removal = await analyzeFeatureRemoval({ repo, head }, 'viewport-bounds');
console.log(formatFeatureRemoval(removal)); // pass { details: true } for individual declarations and limits
```

Runs one batch query (`tags`, `files`, `links`, `decls`, `exports`) and formats five sections: **Tagged**, **Only observed users**, **Shared with others** (separating callers of tagged files from callers of untagged files in the same folders), **Untagged in area** (grouped per file by default, noting unread files), and **Unresolved links & limits** (grouped by kind by default). A file-level `@feature` tag on `mod.rs`, `lib.rs`, or `index.*` covers only that file, never sibling files.

**Caveat:** runtime registration, dynamic dispatch, string-keyed lookups, and build/config wiring are not visible to static imports. Package manifest entry points (such as `package.json` `bin`/`main`/`exports`) are not tracked by the engine. `"only observed users"` is a static observation, never a guarantee that code is safe to delete.
