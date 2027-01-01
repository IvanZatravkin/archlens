---
name: code-tags
description: Query `.archlens/tags.yaml` and `.archlens/project-map/` code tags, tag new exports (`@topic`, `@feature`), handle non-blocking duplicate hints, and analyze feature removal.
---

# Code Tags

ArchLens extracts comment-only `@feature`, `@topic`, and configured custom tags across TypeScript/TSX/JS, Rust, and WGSL on request. Tags tie code directly to the project's topic vocabulary and live project map without runtime overhead when unrequested.

## 1. Vocabulary sources

- **Topics and custom dimensions:** `.archlens/tags.yaml`. Never copy feature IDs or descriptions into `tags.yaml`.
- **Feature IDs:** `.archlens/project-map/*.yaml` (read live by the tag registry and removal tool).
- Slugs match `[a-z0-9][a-z0-9-]*`.

## 2. Tag syntax and placement

Write one tag per comment line (or multiple lines in a block comment) with no trailing prose:

```ts
// @topic clamping
// @feature viewport-bounds
export function clampViewport(value: number): number { ... }
```

```ts
// @topic [clamping, range]
```

- **File-level tag:** top-of-file comment separated by a blank line from the first code line, directly before `import`/`use`/`mod`/`package`/`enable`/`diagnostic`, or a Rust `//!` inner doc comment.
- **Declaration/member tag:** comment block directly above the target with no blank line between the comment and the declaration (decorators, `#[...]` attributes, WGSL attributes, and modifier lines are allowed in between).
- Other `@` words (`@param`, `@returns`, `@deprecated`, `@vertex`, `@group`, etc.) are ignored.

## 3. Querying tags and finding existing words

```js
import { loadTagRegistry, queryTags, suggestNearestTags } from './clients/query/index.mjs';

const registry = loadTagRegistry({ repo: '.' });
const view = await queryTags({ repo: '.', head: 'HEAD' }, registry);

view.list(); // counts & files per registered tag
view.places('topic', 'clamping'); // every occurrence of @topic clamping
view.forPlace('src/math.ts', 'clampViewport'); // tags at one file/symbol
suggestNearestTags(registry, 'topic', 'clamp'); // nearest registered slugs
```

Before inventing a new topic word, check `suggestNearestTags` or `view.list()`.

## 4. Running the tag check CLI

```sh
node scripts/check-tags.cjs [--base <ref>] [--head <ref>] [--all] [--no-hints] [--require-binary] [--strict-gaps]
```

- **Part 1 (blocking):** unknown tag values (with nearest suggestions) and dangling `@feature` tags whose map entry no longer exists.
- **Part 2 (blocking):** new exported functions/components/classes missing `@topic`, and new or `done` non-process map features with zero `@feature` placements.
- **Part 3 (non-blocking hint):** compares newly added functions (exported or private) sharing `@topic` tags against existing same-language declarations, ranked by `usingFiles`. Prints up to 3 matches (`--all` shows more). Silent when all matches share only the same `@feature`. Never fails the check.
- If the native `archlens` binary is missing, the CLI prints `NOT RUN` and exits `0` (pass `--require-binary` in CI to fail instead). If `.archlens/tags.yaml` is absent, it prints `SKIP` and exits `0`.

When a Part 3 hint appears:

> You added `Name` `[topics]`. Already there: `match1`, `match2`, `match3`. Use it, extend it, or say in one sentence why it doesn't fit.

Either reuse/extend an existing helper or write a concise one-sentence reason in your change note why the new helper is distinct.

## 5. Feature removal question

```js
import { analyzeFeatureRemoval, formatFeatureRemoval } from './clients/query/index.mjs';

const report = await analyzeFeatureRemoval({ repo: '.', head: 'HEAD' }, 'my-feature');
console.log(formatFeatureRemoval(report));
```

The report runs one batch query (`tags`, `files`, `links`, `decls`, `exports`) and separates five sections:

1. **Tagged:** files (file-level vs partial), `ownedFiles`, and tagged declarations.
2. **Only observed users:** files reachable from `ownedFiles` whose every observed importer is inside `ownedFiles ∪ onlyObservedUsers` and that carry no other `@feature` tag. Entry points (`main.rs`, `lib.rs`, root/bin `main.ts`, `index.ts`) are excluded and listed separately.
3. **Shared with others:** dependencies used outside the feature (or tagged with another feature) and external callers importing into tagged files.
4. **Untagged in area:** sibling files and declarations in the same folders that carry no `@feature` tag.
5. **Unresolved links & limits:** unresolved import limits inside the feature area versus elsewhere, plus all engine gaps.

**Caveat:** runtime registration, dynamic dispatch, string-keyed lookups, and build/config wiring are not visible to static imports. `"only observed users"` is a static observation, never a guarantee that code is safe to delete.
