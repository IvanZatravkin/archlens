# Per-folder agent summaries (`archlens-summaries`)

`archlens-summaries` emits compact, revision-pinned per-folder orientation sections into `--out` from one immutable Git commit or a saved review. The default `--layout flat` emits `_root.md`, `<slug>.md`, `manifest.tsv`, and `manifest.json`; `--layout tree` mirrors the repository folders with `ARCHLENS.md` beside each folder, writes `<out>/.ignore` (`!ARCHLENS.md`), and prints one suggested root `CLAUDE.md` convention line.

**Implementers only, never reviewers.** Folder summaries are orientation scaffolding for agents _modifying_ code in a folder. Code reviewers, architecture reviewers, and blind evaluators must never receive installed folder summaries, because summaries omit details beyond the section budget and can bias reviewers away from inspecting actual changed code and `archlens-review` evidence.

**ArchLens never edits instruction files or analysed repos on its own.** `archlens-summaries` never edits any `CLAUDE.md` or `AGENTS.md`, and never writes into the analysed repository unless `--out` points there explicitly. Opt-in placement is a separate manual step with layout-specific Git hiding rules: copying `ARCHLENS.md` files and `.ignore` (or appending `!ARCHLENS.md` to an existing `.ignore`) from a `--layout tree` `--out` directory and hiding them via `info/exclude` or `.gitignore` (never `git add -N` / `--skip-worktree`), or installing `--layout flat` sections into linked worktree `CLAUDE.md` / `AGENTS.md` files via [tools/folder-summaries/](../tools/folder-summaries/install.sh) (which isolates per-worktree state with index flags instead of `info/exclude`).

## Usage

From a Git repository at a pinned commit (or `HEAD`):

```sh
node dist/cli/summaries.js --repo /path/to/repo --rev HEAD --out /path/to/out
node dist/cli/summaries.js --repo /path/to/repo --rev HEAD --layout tree --out /path/to/out
node dist/cli/summaries.js --repo /path/to/repo --rev main --cache /path/to/cache --config archlens.json --out /path/to/out --json
```

From the head side of an existing `archlens-review` report (no compiler pass):

```sh
node dist/cli/summaries.js --report reviews/pr --out /path/to/out
```

Common flags:

- `--repo <path>` and optional `--rev <ref>` (default `HEAD`): analyze one immutable Git commit via `readGit` / `resolveRevision` without checkout or target execution. Mutually exclusive with `--report`.
- `--report <dir>`: read the head side of a review saved by `archlens-review` (its `--out` directory). Mutually exclusive with `--repo`, `--rev`, `--cache`, `--config`, and `--project`.
- `--out <dir>` (required): output directory. Refuses an existing non-empty directory unless `--force` is passed.
- `--layout <flat|tree>` (default `flat`): `flat` writes `_root.md` and `<slug>.md` in `--out`; `tree` writes `ARCHLENS.md` at `<out>/ARCHLENS.md` and `<out>/<rel-dir>/ARCHLENS.md` mirroring the repository's folders, writes `<out>/.ignore` (`!ARCHLENS.md`), and prints one suggested root `CLAUDE.md` line.
- `--force`: allow writing into a non-empty `--out` directory (for example, a scratch copy of the repo root).
- `--cache <dir>`: optional `analysisCache` directory (`src/workspace/cache.ts`) for `--repo` runs.
- `--config <file>` / `--project <tsconfig>`: data-only analysis configuration and repository-relative compiler config (`--repo` only).
- `--depth <n>` (default `3`): max folder depth inside package/`src/` roots.
- `--max-tokens <n>` (default `350`): per-section budget (`approxTokens = round(bytes / 3.5)`, `maxBytes = floor(n * 3.5)`, `1225` bytes at `350`).
- `--json`: print `manifest.json` to stdout.

## Output layout and budget

- **`--layout flat` (default)**: writes `_root.md` (repository-level overview: `Top-level areas`, `Entry points & tooling`, `Not covered`) and one `<slug>.md` per depth-`N` production folder. Each section is wrapped in `<!-- archlens:start -->` / `<!-- archlens:rev:<sha12> -->` and starts with the visible heading `## ArchLens (generated from code at <sha12>; facts, not rules)` before `<!-- archlens:end -->` (`unpinned` when `--report` came from directory snapshots without a commit SHA).
- **`--layout tree`**: writes the root summary at `<out>/ARCHLENS.md` and each folder summary at `<out>/<rel-dir>/ARCHLENS.md` (mirroring the repo's folders), plus `<out>/.ignore` containing `!ARCHLENS.md` (so `rg` still searches `ARCHLENS.md` when Git ignores it), alongside `manifest.tsv` and `manifest.json`. Each `ARCHLENS.md` starts on line 1 with `<!-- archlens:rev:<sha12> -->` followed by `## ArchLens (generated from code at <sha12>; facts, not rules)` (without `<!-- archlens:start -->` / `<!-- archlens:end -->` injection markers), and the CLI prints one suggested root `CLAUDE.md` convention line to stdout (also recorded as `suggestedRootLine` alongside `ignoreFile: ".ignore"` in `manifest.json`).
- **Scope and exclusions**: one section per depth-`N` physical folder with at least one non-test, non-generated source code file (`.d.ts`-only directories, dot-prefixed folders like `.storybook`/`.vscode`, `__mocks__`, `fixture`/`fixtures`, `__tests__`, and `test`/`tests` folders are excluded; test-support modules such as `testing`, `test_utils`, and `test-utils` still get sections, matching the trialled prototype).
- Lines per module: header (`files`, `lines`, `fan-in`, `fan-out`), `Entry points`, `Files` (each file path with a short role from its leading/doc comment, or `no doc comment`; ranked by callers/exports/lines when omitted for budget), `Exports` (ranked by callers/kind, each listed declaration carrying its source path when unambiguous), `Depends on` (`+ ext`), `Depended on by`, `Widely used` (top-10 global symbols with source paths placed once on the shallowest multi-module anchor of a top-level area), `Reusable helpers`, and `Tests` (own-folder tests sorted first, runner inferred from captured `package.json`).
- `manifest.json` and `manifest.tsv`: deterministic manifest recording `schemaVersion`, `generatorVersion`, `layout`, `revision` (`null` if unpinned), `sha12`, `pinned`, `overBudgetCount`, min/max section tokens, and per-section `bytes`, `approxTokens`, and `overBudget`.
- Each section walks a deterministic preset ladder until it fits within `--max-tokens` and `maxBytes`. If even the smallest preset exceeds budget, the section is kept intact (never silently truncated) and marked `overBudget: true`.

## Limits

- **Static capture only:** Literal import targets are captured; computed or unresolved targets, runtime-only loading, worker `postMessage`, DOM/event bindings, and `.d.ts`-only directories are not. Target code and target `node_modules` are never executed or resolved.
- **Direct-dependency helpers only:** `Reusable helpers` only considers exported runtime symbols in direct dependencies (`Depends on`), scoped to declared workspace `package.json` dependencies, excluding global top-10 symbols, `TEST_PATH` folders (`testing`, `test_utils`, `test-utils`, `__tests__`, `__mocks__`, `tests?`, `fixtures?`), and class signatures.
- **External-API affinity:** Helper ranking requires shared external package usage between the target folder and the helper's AST body. Pure local helpers with no shared external packages are not ranked there. Older reviews without per-declaration `externalPackages` fall back to file-level `@package` edges.
- **Captured test inference:** `Tests` commands are inferred from captured `package.json` scripts and static edges, and may miss tests outside captured scope or custom runners.

## Opt-in `ARCHLENS.md` tree convention (`--layout tree`)

For opt-in folder summaries without modifying existing tracked `CLAUDE.md` / `AGENTS.md` files per folder:

1. **Generate into a scratch `--out` directory** (or a scratch copy of the repo root with `--force`), keeping ArchLens out of the analysed repository unless `--out` points there explicitly:
    ```sh
    node dist/cli/summaries.js --repo /path/to/repo --rev HEAD --layout tree --out /tmp/archlens-tree
    ```
    Copy the `ARCHLENS.md` files and `.ignore` into the trial worktree root (or run `--out /path/to/trial-worktree --force` if the repo has no conflicting `manifest.json`, `manifest.tsv`, or `.ignore`). If the project already has a root `.ignore`, append `!ARCHLENS.md` to it rather than replacing the file (do not overwrite an existing `.ignore` via `--out ... --force`). ArchLens never edits any `CLAUDE.md` or `AGENTS.md`.
2. **Hide the generated files with `info/exclude` or `.gitignore` (never `git add -N` or `--skip-worktree`), while keeping `ARCHLENS.md` visible to `rg`:**
    - **Why root `.ignore` is needed:** hiding `ARCHLENS.md` from Git (`info/exclude` or `.gitignore`) also hides it from ripgrep (`rg`), because `rg` respects Git ignore rules by default. A root `.ignore` containing `!ARCHLENS.md` re-includes `ARCHLENS.md` for `rg`, while Git still ignores both `ARCHLENS.md` and `.ignore` when the exclude file lists them.
    - **`info/exclude` (recommended for trials):** resolve the common Git exclude file via `git rev-parse --git-path info/exclude` (in a linked worktree `.git` is a file, so `.git/info/exclude` does not exist; the file lives at `$COMMON_DIR/info/exclude`) and add `ARCHLENS.md` and `.ignore` (when `.ignore` is created rather than already tracked; plus `manifest.tsv` and `manifest.json` if generated directly into the worktree). **Cost:** `$COMMON_DIR/info/exclude` is shared repo-wide across all worktrees and the main checkout, unlike `install.sh`'s per-worktree isolation; for `ARCHLENS.md` and `.ignore` this is harmless when only the trial worktree has them (verified by the sample project lead), and leaves tracked files untouched, though temporary entries should still be cleaned up after.
    - **`.gitignore`:** add `ARCHLENS.md` and `.ignore` (when `.ignore` is untracked; plus `manifest.tsv` / `manifest.json` if written directly into the worktree) to `.gitignore`. **Cost:** `.gitignore` is a tracked repository file (or adds a new untracked root file), so editing it dirties the worktree diff and requires reverting before commit or review unless the ignore rule is intentionally committed repo-wide.
    - **Banned:** never run `git add -N` or `git update-index --skip-worktree` on `ARCHLENS.md` files. Those index flags are reserved for `--layout flat` (`install.sh`) where `CLAUDE.md` / `AGENTS.md` may already be tracked; `ARCHLENS.md` files must stay untracked and ignored rather than registered in Git's index.
3. **Add the root line in the trial arm only (implementer only):** add the single convention line printed by `--layout tree` to the root `CLAUDE.md` in the trial arm only (never in the control arm or reviewer environments):
    > Each folder may contain an ARCHLENS.md: a generated summary of that folder (its revision is in the first line). Read it when you need orientation in that folder; it may be stale if the folder changed since.
4. **Remove summaries, `.ignore`, and the root line before any reviewer runs:** the `ARCHLENS.md` files, `.ignore` override, and root `CLAUDE.md` line are for the implementer only. Delete all copied `ARCHLENS.md` files, delete the copied root `.ignore` (or, if the project already had a root `.ignore`, remove only the appended `!ARCHLENS.md` line), revert any temporary `info/exclude` or `.gitignore` edits, and remove the single root `CLAUDE.md` line once the trial or implementation finishes and **before any reviewer runs** — leaving the root `CLAUDE.md` line behind delivers it to reviewers too.
5. **Known risk:** placing `ARCHLENS.md` files inside the repository tree can trip a project's own file checks, directory scanners, or repository-hygiene tests (observed in sample project pair 3).

## Installing into a linked worktree (`--layout flat`)

Run the companion shell scripts by hand when setting up an implementer's linked `git worktree` (the CLI never runs them):

```sh
tools/folder-summaries/install.sh /path/to/linked-worktree /path/to/out
tools/folder-summaries/uninstall.sh /path/to/linked-worktree
```

- **Implementers only, never reviewers.** Install folder summaries only for agents modifying code in a linked worktree. Never install them in a main checkout or a reviewer's worktree.
- **Run uninstall before review starts.** Run `tools/folder-summaries/uninstall.sh /path/to/linked-worktree` before starting review, confirm `git status --porcelain` is clean, and then check the reviewer's transcript has no archlens markers (`<!-- archlens:start -->`, `<!-- archlens:rev:`, or `## ArchLens (generated from code at`).
- **Linked worktrees and exact commit pin:** Both scripts refuse the main checkout. `install.sh` requires a pinned `manifest.json` whose `revision` equals the worktree's full `HEAD` SHA, and refuses a second install while a manifest already exists.
- **Target selection:** `install.sh` skips `_root.md` (`.`), appends to `AGENTS.md` when present, otherwise appends to `CLAUDE.md`, and creates `CLAUDE.md` only when neither file exists. It refuses symlinks and any file already containing `<!-- archlens:start -->`.
- **Per-worktree isolation:** `install.sh` never writes under the shared git directory (`$COMMON_DIR`, including `info/exclude`), because `CLAUDE.md` / `AGENTS.md` can be tracked or authored independently in other worktrees and hiding them repo-wide would mask real instruction files there (unlike dedicated `ARCHLENS.md` files in `--layout tree`, which may use `$COMMON_DIR/info/exclude` or `.gitignore`). Per-worktree state for `--layout flat` lives solely in `$GIT_DIR/archlens-folder-summaries.manifest` and that worktree's index (`git update-index --skip-worktree` on appended tracked files; `git add -N` plus `--skip-worktree` on created files).
- **Clean restore:** `uninstall.sh` strips only the recorded block and separator from appended files (restoring byte-identical originals when no other edits touched those lines), deletes created files, clears the index flags, removes `$GIT_DIR/archlens-folder-summaries.manifest`, and leaves `git status --porcelain` clean. It touches `$COMMON_DIR/info/exclude` only when a legacy marker block for that specific worktree already exists.
