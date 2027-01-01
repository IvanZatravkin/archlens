# archlens-evidence

Only the host reads files and Git. The CLI uses `Demand::collect` and `evidence::engine`.
The engine knows each family even when no input arrived. Use `archlens_query` for
evidence demand and import `EngineQuery` to run a recipe. Read shared facts from
`archlens_core`. Shared parsers in `archlens_inputs` are available only to tests.
Keep a parser used only by your source in its folder.

1. Create `src/<source>/mod.rs` with its helpers and tests. See `src/cpu/mod.rs`.
2. Define `pub(super) const SOURCE: Source` with its collector and families. For each `Family`,
   name the provider, kind and `JoinKey`. Use `EntityId` like `istanbul-by-function` or `File`
   like `git-history-by-file`. Declare `pub(super) const NEEDS: super::Needs` with the inputs
   and code analysis required. Set `on_request: true` for a new source.
3. Read checked `Capture.inputs` and match against `Capture.code` or `Capture.head`. Return
   `Ok(None)` for absent input. Return a limit and no rows for a revision mismatch.
   A new input needs a field in `Inputs` and an explicit value from each host, including
   `None` where the host cannot supply it.
4. Return a `ProviderOutput` with the kind in `collected`. Give each `extension` a unique id,
   family subkind and scalars with units. Supply `attrs.joinKey` only for a confirmed link.
   Keep one summary per key. Retain unlinked observations with a gap. Omit unknown
   values and scope limits to paths or subjects. Test a measured value and a gap.
5. Append the folder name and a comma to `sources!` in `src/lib.rs`. The compiler requires both constants.
   `every_folder_has_one_source` catches omitted folders and loose Rust files. A separate
   test checks for duplicate providers and family names.

`scripts/check-source-size.cjs` (`scripts/source-size/`): 400 code lines, 120-line Clippy bodies. R102 is the sole size exception: the ordered TS7 data array at `crates/archlens-tsrs/src/ts7_libs/files.rs`.
