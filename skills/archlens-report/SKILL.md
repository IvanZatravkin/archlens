---
name: archlens-report
description: Build a checked "where code runs" change report for a commit pair with archlens-report — facts, report file, check, render, look at the page.
---

# ArchLens change report

Agents use ArchLens to write explanations of a project or a change that are tied to the code and checked against it, so people and agents can judge it; automatic diffs are one input, not the product.

You write one `*.report.yaml` bound to two commits (or one `revision:` in single-revision mode). `archlens-report` gives you the facts, checks your anchors, module contracts, call arrows, line numbers, and markers against the captured source, and renders the page. Every lane, box, port, and arrow points at real code; only captions are free text. Never run the analysed project's code, tests, or config.

## Canonical one-shot loop & disk cache

Use one capture for the whole authoring loop, then iterate with `check --render` (which runs `resolveReport` once in memory and writes `report.html`, `diffs.html`, and `report.txt` when passing):

```sh
archlens-report facts --repo REPO --base BASE --head HEAD --config trusted-config.json --project pkg/tsconfig.json > facts.txt
archlens-report check --report change.report.yaml --repo REPO --base BASE --head HEAD --config trusted-config.json --project pkg/tsconfig.json --render --out OUT
```

- **Running the commands.** Run `archlens-report` (and the sibling `archlens-*` commands) from `PATH` when installed; inside an ArchLens checkout where they are not on `PATH`, run the checkout's built command with the same arguments. On a large mixed-language repository (such as ArchLens itself), `check` can exceed a default runtime heap cap; if it runs out of memory, raise the runtime's memory limit and rerun.
- **Disk cache.** ArchLens stores analysis results, review bundles and final `facts --repo` text outside the repository. It uses `$ARCHLENS_CACHE_DIR`, `$XDG_CACHE_HOME/arch-lens` or `~/.cache/arch-lens`. Override with `--cache <dir>` or disable with `--no-cache`. A path inside the target repo, `--review` directory or current Git checkout falls back to `os.tmpdir()`.
- **Reusing results.** Wait for `facts` to exit before starting `check` or `render`. It prints the text before saving the stores and shared bundle. Repeating the same `facts` command can read the saved text directly.
- **Nested projects.** ArchLens looks for `tsconfig.json` or `jsconfig.json` at the root. If there is no root config, `facts` lists nested configs when the head contains TypeScript. With a root config, it lists nested configs covering changed TypeScript paths outside the known root selection. An explicit project suppresses this hint. Select one with `--project <repo-relative-tsconfig.json>` or `"project": "<path>"` in `--config`.
- **`--preview-faults`:** By default, `check --render` refuses to write HTML/text on any failure (`exit 1`). Pass `--preview-faults` to attach failing fault models (`previewFaults: true`) for diagnostic rendering while still exiting `1` (ignored if file/line anchors or revisions fail).

The examples use a synthetic audio app whose block mixing moves from the page into a DSP worker. The complete example is `template.report.yaml` next to this file.

## 1. Facts

```
archlens-report facts --repo REPO --base BASE --head HEAD --config trusted-config.json > facts.txt
```

A large repository takes a few minutes. `--review <dir>` reuses a saved `archlens-review` report (the directory its `--out` named), and `--merge-base` compares `merge-base(base, head)` to `head`. See [Merge-base drift check](#6-merge-base-drift-check) below to audit unplanned cross-packet edges from the same review directory.
The `--config` file is optional only when the change runs from a root HTML module script and no unrelated HTML pages sit in the snapshot; without `--config`, HTML auto-discovery can pick up bundled example or test HTML pages and mark your changed `src/` files as unreached (`[-]`). For non-browser entrypoints (CLI, library, Node worker), or to suppress HTML discovery, pass `--config` with `"discoverHtml": false` (see [Execution and evidence](../../docs/reference.md#execution-and-evidence)):

```json
{
  "execution": {
    "entries": [
      { "file": "src/main.ts", "kind": "browser-main", "mode": "app" },
      { "file": "src/cli/report-ts.ts", "kind": "node-main", "mode": "cli" }
    ],
    "discoverHtml": false,
    "callbackPresets": ["react"],
    "callbacks": [
      { "module": "mobx-react-lite", "export": "observer", "argument": 0, "trigger": "render" }
    ]
  },
  "channels": [
    {
      "id": "http-sessions",
      "label": "HTTP session RPC",
      "send": { "scope": ["src/frontend/**"], "call": "apiPost", "keyArg": 0 },
      "receive": { "scope": ["src/backend/**"], "call": "post", "keyArg": 0 }
    }
  ]
}
```

With no HTML entry, pick the app start, Storybook story or test harness whose code reaches the change
(`"file": "src/mixer.stories.tsx", "symbol": "MixerDemo"` runs that component), and record the choice
as a premise in `note`. When a story export is an object (`{ render: () => <Mixer /> }`), name the
component it renders as `symbol`, even if that component is not exported.

`facts.txt` starts with the three binding lines your report must copy. It then lists:

- **contexts** at base and head: `main` is the page thread; a worker is named after its entry file
  (`dsp.worker`). Each shows the line that creates it.
- **messages** `m1…mN` per side: direction, `structured-clone-request` or `transfer-request`, send and
  receive file:line. Ids follow the bundle's order; rerun `check` after rerunning facts.
- **procedures whose context membership changed**, grouped by `[base contexts] -> [head contexts]`.
- **changed files** by category with `+added −deleted` and the contexts reaching each.
- For changed Python, Go, Ruby, Java and SQL files, the category names the language and `analysis gaps` states which symbol and call facts ArchLens collects.
- **analysis gaps**, then the callables in changed files that no context reaches and the sites whose
  function gets no context. Code nobody reaches is not analysed: a worker it creates is missing. Enable
  `"callbackPresets": ["react"]` in `execution` for built-in React hooks (`useEffect`, `useLayoutEffect`,
  `useCallback`, `useMemo`, JSX `on*`). A remaining `callback-contract-unknown` site is a function passed to
  another library ArchLens does not model (for example `observer(...)`). When the change sits behind one, name
  the component as the entry `symbol`, add a rule for each such call (`"callbacks": [{ "module": "...", "export": "...", "argument": 0, "trigger": "..." }]`),
  rerun facts, and state it as a premise. Do not invent lanes for contexts ArchLens did not find;
  a lane you author anyway has no `context:` and is a premise too.

### Anchors by language

| Language | Anchors and markers that work |
|---|---|
| TypeScript, JavaScript | everything: `symbol`, `within`/`match`, `lines` + `quote`, all markers (including `added` for a new method in an existing file), lane `context`, `message` arrows |
| Rust | `query`, qualified `symbol` (`file#QualifiedName`), `within`/`match`, `lines` + `quote`, and `call` arrows using `arch-engine` scope-resolved syntactic relations (`syntactic (Rust)`, pass `--strict`); `added` passes for new files and new symbols/fields in existing files when the base Rust facts are available; `moved`, lane `context`, and `message` need TypeScript, so lanes are authored lanes |
| Python, Go, Ruby | `query` and qualified `symbol` (`file#QualifiedName`) via `arch-engine`'s tree-sitter layer, plus `match` and `lines` + `quote`. `added` passes for new files and new symbols/fields in existing files only when the base is cleanly parsed and absence is proven; missing/unavailable grammars, base parse errors, or ambiguous matches stay `unknown` (failing `--strict`). Scope-resolved Python `call` arrows use `arch-engine` syntactic relations (`syntactic (Python)`) and pass `--strict`; Go and Ruby generic name-only `call` matches stay `not checked` (failing `--strict`). `moved`, lane `context`, and `message` need TypeScript, so lanes are authored lanes |
| WGSL and YAML | `file` + `lines` + `quote` and `match` (`within` also supports WGSL; YAML declarations are opened through `yaml()` for `query` and qualified `symbol` anchors). `added` can pass for new declarations in existing files when their base facts prove absence. `moved`, lane `context`, and `message` need TypeScript, so lanes are authored lanes |
| Other captured text files (Java, SQL, C/C++, …) | `file` + `lines` + `quote`, and the `modified` or unmarked marker. `added` passes only for a new file; new lines in an old file take `modified`. Listed languages without a grammar report `not collected` / `unknown` on `symbol` or `call` checks. |

With no TypeScript or JavaScript at a side, facts says so instead of asking for an entry point.
Python, Go and Java code is coloured in the panels.

## 2. Choose lanes and elements

- **Lanes:** one per thread or device when a change spans threads or devices. For a **single-thread change** (for example a pure CLI or library refactor), do not pack every box into one lane — stacking many boxes vertically produces narrow (`~278px`) columns well over `2,000px` tall and causes adjacent and gutter-skipping arrow labels to pile up under one box; use 2–3 stage/module lanes side-by-side (authored lanes without `context:`) so flow reads horizontally row by row. `context:` names a facts context and is
  checked. A GPU, audio or other device lane has no context: it is anchored at the code that opens the
  device (`new AudioContext(`), and nothing proves which thread issues its work. The page writes
  "anchored, not analysed" under it; do not repeat it in the `caption` (an authored copy is dropped).
- **Pictures:** usually `before` (`side: base`) and `after` (`side: head`).
- **Readability and minimal flow:** about 4–8 boxes per picture. **Rows start at 0**; boxes in the same row sit side by side across lanes. Show real handoffs across threads, processes, and devices (keep each intermediate bridge box in its lane rather than wiring producer straight to final consumer), keep data returns separate from calls with `kind: return` (from callee back to caller) instead of folding returns into call labels or marking them `backward: true`, and collapse helper files, tests, and supporting plumbing that carry no handoff or core state change into `also:` with short captions.
- **Empty lanes:** a lane without a box shows the picture's `empty` caption. Give one lane its own with
  `laneEmpty: { dsp: no DSP worker at base }` so an absent worker does not read as present.

## 3. Write the report file

Copy `template.report.yaml`, paste the binding lines, then replace its lanes and elements.

- An anchor is `{ at: base|head, file, lines: "N" | "N-M", quote }` or `{ at, symbol, lines? }`. Add a
  short exact `quote` whenever you can; it proves the line is the one you meant.
- Every box and arrow needs an anchor at its picture's side. A message or transfer arrow gets its
  anchors from `message: m1`; its kind is `message` for a structured clone and `transfer` for a
  transfer. **A `call`, `return`, or `gpu` arrow needs its own `anchors:`** (unless port-wired, though a TypeScript `return` arrow needs a caller-side receipt anchor to verify flow): anchor a `call` arrow
  at the call site in the caller (`mixBlock(out)` at `src/main.ts:5`), and a `return` arrow from the callee back to the caller (anchored at the receiving call site in the caller, or wired `fromPort` → `toPort`). A `channel` arrow (`kind: channel`, `channel: <id>`) corroborates matching literal keys at configured `channels:` `send`/`receive` calls (and stays `not-checked`).
- **Secondary changed files (`also:`):** Top-level `also:` is a YAML mapping of `<repo-relative-file>: <one-line summary>` (never a list) for changed files without anchored boxes or arrows:

    ```yaml
    also:
      tests/mixer.test.ts: Covers mixer boundary inputs.
      assets/icon.png: Updated icon sprite.
    ```

- **Markers:** `added` (the anchored symbol, or the file without one, is new and every head line is new),
  `modified` (it existed at base and an anchored line changed), `moved`, or none (no anchored line
  changed). Markers apply in both pictures: a base box whose base line changed is `modified` too. An
  unmarked arrow may cross changed lines that a marked endpoint box already anchors.
- **A worked `moved`:** the base anchor sits in code the `from` lane reaches at base, the head anchor in
  code the `to` lane reaches at head:

    ```yaml
    - id: mix
      lane: page
      marker: moved
      moved: { from: page, to: dsp }
      anchors:
          - { at: base, file: src/main.ts, lines: '5', quote: 'mixBlock(out)' }
          - { at: head, file: src/dsp.worker.ts, lines: '3', quote: 'mixBlock(' }
    ```

- **Mark what changed; the page avoids doubled badges itself.** Give each changed box and arrow its
  correct marker. When an arrow and its endpoint box carry the same marker, the page draws one badge.
  An arrow may stay unmarked only when every changed line it anchors is also anchored by a marked
  endpoint box; otherwise the check fails it.
- **Quote any title containing `#`:** `title: "Audio mixing moves to a DSP worker (#12)"`. Unquoted,
  YAML drops everything from `#` on. Quote any flow value containing a comma,
  `{ term: Worklet, text: "a small, real-time thread" }`; unquoted, the comma starts a new key.
- Free text is allowed only in `title, lead, note, label, caption, sub, panel, empty, laneEmpty, term,
  text` and `also` values; a `file:line` written in a caption must exist and use the repo-relative path
  (`src/dsp/mix.ts:5`, not `mix.ts:5`).
- **Fallback paths** (`if Worker is undefined, it runs on the page`) go in `panel` or `note` text, not as
  a second drawn path, unless the fallback is the change's point.
- **Measured time lanes (`timings:`):** When Trace Event JSON inputs are passed with `--inputs` / `--inputs-base`, add an optional `timings` block binding `base` / `head` (`label`, `run`, optional `source`), `title`, `axisLabel`, `unit` (`us` | `ms` | `s`), `ticks` (starting at `0`), and `tracks` (`id`, `label`, optional `lane`, and `thread_name` or `pid`/`tid`). Never author widths, start times, or durations (`check` rejects them); missing sides/tracks and `unmeasured: true` spans render hatched.
- **Query-ranked bars (`barPicture:`):** Supply `query`, `value`, and `unit`, with optional `title`, `lead`, `label`, `rowLabel`, `compare`, and `highlight` (`lowest-share` or `lowest-compare`). Function rows put the function name above `file:line`; file rows put the file name above its folder, linking to `diffs.html`, and `*Us` attributes scale to `ms` when `unit: ms`. Add `compare` to draw a second column beside the first: set `value` and `total` (plus optional `unit`, `label`, `partLabel`, `restLabel`) for a `0–100 %` share bar with hatched remainder, or `value` and `unit` for a plain number. Missing compare values stay in place as `not measured` (never `0`), and both values appear in text and JSON. Git-history file queries rank newly added files still present at head (`churn`, `addedLines`, `deletedLines`, `churnAfterAddLines`, `laterCommitCount`); filter with `repositoryFiles` globs before `attach`. Inspect rows with `archlens report facts --repo REPO --base BASE --head HEAD --query @query.json` or `archlens query`. Example:

  ```yaml
  barPicture:
    lead: Slowest changed functions beside the share of executable lines run in tests.
    query:
      v: 1
      steps:
        - [extensions, {kind: changed-function}]
        - [join, declaration]
        - [attach, {kind: cpu-profile-by-function, as: cpu}]
        - [attach, {kind: istanbul-by-function, as: cov}]
        - [where, {gt: {"cpu.selfUs": 0}}]
        - [orderBy, {attr: cpu.selfUs, direction: desc}]
        - [limit, 13]
    value: cpu.selfUs
    unit: ms
    label: CPU self time
    rowLabel: Changed function
    compare:
      value: cov.coveredLines
      total: cov.executableLines
      unit: lines
      label: Code run in tests
      partLabel: Ran in tests
      restLabel: Never ran
    highlight: lowest-share
  ```
- **Rust crate graph (`crates:`):** When a captured revision contains a Cargo workspace, add an optional `crates:` block. List the `crates` to draw (`id`, optional `focus`, `caption`, `marker`: `added | removed | unchanged`), collapse unchanged neighbours into `groups` (`id`, `label`, `members`; any leading count in `label` must match `members.length` and no group may hide a changed crate or edge), group drawn nodes/groups top-down with `bands` (`label`, `members`), draw `edges` (`from`, `to`, optional `kind`: `normal | dev | build`, `platform` as written, `marker`: `added | removed | modified | unchanged`, `caption`, and optional `evidence: { file, line, at? }` resolved against parsed Rust `use` edges), optionally draw changed/relevant `modules` (`id`, optional `focus`, `caption`, `marker`) and `uses` (`from`, `to`, optional `path`, `file`, `line`, `marker`, `caption` — every changed `use` edge behind a drawn crate edge must appear in `uses` or `evidence`, except edges from `#[cfg(test)]` modules and Cargo test targets (`tests/*.rs`), which are reported as not checked unless the block sets `testUses: true`), and optionally verify indirect reachability with `paths` (`side`, `from`, `to`, `through`, optional `platform` and `features: [crate/feature]`, `caption`). Anchors come from parsed `Cargo.toml` and tree-sitter Rust facts, never from the spec.

    ```yaml
    crates:
      title: audio-app adds a direct wasm32 dependency on audio-mix
      bands:
        - { label: app crates, members: [audio-app, audio-ui] }
        - { label: dsp crates, members: [g-dsp, audio-mix] }
      crates:
        - { id: audio-app, focus: true }
        - { id: audio-ui }
        - { id: audio-mix }
      groups:
        - { id: g-dsp, label: 2 other dsp crates, members: [audio-dsp, audio-types] }
      edges:
        - { from: audio-app, to: audio-mix, platform: 'cfg(target_arch = "wasm32")', marker: added,
            evidence: { file: crates/audio-app/src/lib.rs, line: 10 } }
        - { from: audio-app, to: audio-ui, platform: 'cfg(target_arch = "wasm32")' }
        - { from: audio-ui, to: audio-mix }
      paths:
        - { side: base, from: audio-app, to: audio-mix, through: [audio-ui],
            platform: 'cfg(target_arch = "wasm32")', caption: Indirect path already existed at base. }
    ```
- **Module contract diagrams (`inputs[]`, `outputs[]`, `types`, `level`, `overview`, `zoom`, `fromPort`/`toPort`, `bundle`):** Generalize the `frame:` access/resource pattern onto `picture` boxes to show typed inputs/outputs, shared type definitions, overview/detail zoom navigation, and bundled parallel wires:
  - Top-level `types:` maps type IDs to `{ label?, kind?: ts | wgsl | rust | message | authored, definition?, caption?, anchor?, anchors? }`.
  - Box `inputs[]` / `outputs[]` declare `{ id?, name, type?, typeRef?, mode?, slot?, version?, sourceTag?, toTag?, message?, caption?, anchor?, anchors? }`. Rendered `displayType` always shows the compiler-, Naga-, or Rust-derived signature when extracted; authored vs. derived type-text differences mark the port `not checked` (never `fault` on formatting) and show both in the click panel. A port with only a `typeRef` reads verified when a function signature in the box's anchored code names that type, as a parameter for an input and as the return type for an output; otherwise it reads `not checked`. Ports whose claim was checked carry no badge.
  - Picture `level: overview | detail`, `overview: <overview-pic-id>`, box `zoom: <detail-pic-id>`, and `bundle: true | auto` connect overview diagrams to detail diagrams with `zoom ↗` and `← Back to <overview>` navigation. Bundling is opt-in; see [Port wiring](#port-wiring).
  - Arrows connect specific ports with `from: <box>.<port>` and `to: <box>.<port>`, or with `fromPort` and `toPort` (defaulting port IDs to `slug(name)`). See [Port wiring](#port-wiring).

    ```yaml
    types:
      frame-cfg:
        label: FrameConfig
        kind: ts
        anchor: { at: head, file: src/main.ts, match: 'interface FrameConfig' }
    pictures:
      - id: overview
        side: head
        title: Audio pipeline overview
        level: overview
        bundle: true
        boxes:
          - id: host
            lane: page
            title: HostBridge
            zoom: pass-detail
            anchors: [{ at: head, symbol: startAudio }]
            outputs:
              - { id: cfg, name: config, typeRef: frame-cfg, toTag: '→', anchor: { at: head, symbol: startAudio } }
          - id: worker
            lane: dsp
            title: DSPWorker
            anchors: [{ at: head, file: src/dsp.worker.ts, lines: '1-6' }]
            inputs:
              - { id: cfg-in, name: cfg, typeRef: frame-cfg, sourceTag: CPU }
        arrows:
          - { id: send-cfg, from: host, to: worker, fromPort: cfg, toPort: cfg-in, kind: call, anchors: [{ at: head, file: src/main.ts, lines: '4' }] }
    ```

- **GPU frame graph (`frame:`):** Add an optional `frame:` block for ordered GPU passes (`steps`) and resources (`resources`). Declare `resources` (`id`, optional `title`, `format`, `size`, `seeded`) and ordered `steps` (`id`, `kind`: `render-pass | compute-pass | upload | copy | present`, optional `pass`, `guard`, `coalesces`, `anchors`, `reads[]`, `writes[]` with `resource`, `mode`: `clear-write | load-write | sample | storage-read | storage-write | cpu-upload | blit-read`, optional `loadOp`/`storeOp`, `slot`, `version`, and `anchor`). Every claim shows its proof level: `call-shape` (matched standard wgpu/WGSL tokens or data-only `frame.callShapes` patterns in trusted `--config`), `ir-wgsl` (Naga IR 30.0.2 resource/access proof on WGSL shaders), `consistency` (YAML order/version checks for same-pass read+write or unproduced reads, not code proof), `measured` (bound `--inputs` `gpu-frame` pass counts; unmeasured fields render as `unmeasured`), or `authored`.

    ```yaml
    frame:
      title: Audio spectrum upload feeds the waterfall pass
      resources:
        - { id: spectrum-tex, title: Spectrum texture, format: RGBA16Float, size: 1024x256 }
      steps:
        - id: fft-spectrum
          title: Write FFT bins
          kind: render-pass
          coalesces: { caption: Contiguous bin quads share one clear pass }
          anchors: [{ at: head, file: src/audio/spectrum_pass.rs, lines: '40-44', quote: 'LoadOp::Clear' }]
          writes:
            - { resource: spectrum-tex, mode: clear-write, loadOp: clear, version: v0,
                anchor: { at: head, file: src/audio/spectrum_pass.rs, lines: '42', quote: 'LoadOp::Clear' } }
        - id: waterfall
          title: Draw waterfall display
          kind: render-pass
          anchors: [{ at: head, file: src/audio/waterfall.wgsl, lines: '12-16', quote: 'textureSample(' }]
          reads:
            - { resource: spectrum-tex, mode: sample, slot: '@binding(2)', version: v0,
                anchor: { at: head, file: src/audio/waterfall.wgsl, lines: '14', quote: 'textureSample(' } }
    ```
- **Composed WGSL shaders (`wgsl.compose` in data-only `--config` JSON or YAML):** When shaders prepend shared preambles at runtime (either `.wgsl` files or inert `const NAME: &str = r#"..."#;` / `"..."` string literals in `.rs` files), configure `wgsl.compose` rules (`shaders` globs + ordered `preamble` entries). Preambles are read strictly from the active revision snapshot (failing closed per file if missing or non-literal) and line numbers/spans map back to the original `.wgsl` file:

    ```json
    {
      "wgsl": {
        "compose": [
          {
            "shaders": ["crates/render/shaders/vfx/*.wgsl"],
            "preamble": [{ "file": "crates/engine/src/shader.rs", "rustConst": "PRELUDE" }]
          }
        ]
      }
    }
    ```

### Port wiring

A port wire starts on a producer's output port and ends on the consumer's input port. Name the ports in either of two forms:

```yaml
- { id: feed, from: start.block-out, to: mix.block-in, kind: transfer, message: m1 }
- { id: feed, from: start, to: mix, fromPort: block-out, toPort: block-in, kind: transfer, message: m1 }
```

- **Box and port in one value.** A value equal to a box id names that box. Otherwise the longest box id followed by `.` names the box, and the rest names the port. A box id that contains a dot stays whole. An empty port name, an unknown box, or a dotted value combined with `fromPort`/`toPort` fails the check.
- **Port ids are unique per direction.** `from` reads an output and `to` reads an input, so an input and an output may share an id.
- **Box-to-box arrows keep today's form.** `from: start` without a port is still a box-to-box arrow.
- **One port only** (`from: start`, `to: mix.block-in`): the port must exist, there is no type mapping, and the proof is the call, return, message or gpu flow proof.

**Value ports.** A port wire carries a value. The producer's output type feeds the consumer's input type, and the check compares the two. Function ports wire only to function ports: a callback's `typeRef` on both sides. A call that carries no typed value is drawn box to box, or with only `to: box.port`; the call-site proof checks it.

```yaml
# Wrong: the producer's function is wired into a buffer input. A function is not a block.
- { id: bad, from: mix.mix-fn, to: out.block-in, kind: call, anchors: [...] }   # mix-fn: mix-block-fn, block-in: block-buffer → fault
# Right: the block the producer outputs feeds the buffer input.
- { id: good, from: mix.block-out, to: out.block-in, kind: call, anchors: [...] } # both: block-buffer → verified-ts
# Right: a call with no typed value stays box to box.
- { id: call, from: start, to: mix, kind: call, anchors: [...] }
```

`block-buffer` and `mix-block-fn` are declared in the top-level `types:` map. The `anchors` are elided.

**Type verdicts.** Each port pair gets one verdict, using the proof levels in the table below.

- **TypeScript:** `verified-ts` when the compiler says the producer type is assignable to the consumer type. `fault` when it says not, with both printed types. `not-checked` with a reason when the compiler cannot settle it: an unresolved import, an `any` type, a missing declaration, or no captured tsconfig. Two ports with the same `typeRef` are an exact match and need no compiler.
- **WGSL:** `ir-wgsl` when the Naga types and binding kinds match. `fault` on a scalar class mismatch, or a texture and sampler swapped.
- **Rust:** `syntactic-rust` when the derived Rust types match textually. Otherwise `not-checked`. Text alone never gives a fault.
- **Different `typeRef`s** on ports the check cannot compare: `fault`, because the report contradicts itself. Different authored type text with no `typeRef` is `not-checked`.
- **Cross-language wires,** such as Rust to WGSL: `not-checked`.

**`convert: <text>`** is an explicit authored mapping. It makes the type verdict `authored` and shows the text on the wire. It overrides a type mismatch, but not a fault on an endpoint port. Flow is still required.

**Flow verdicts** follow the type verdict. A `call` uses the call-site proof. A `return` runs from callee to caller (`from: callee[.out]`, `to: caller[.in]`, `kind: return`) and is verified (`verified-ts`) only when a TypeScript anchor in the caller box resolves to a non-`void`, non-`any` call to the callee whose returned value is received (not discarded). It is a `fault` when the anchored call returns `void`/`never`, resolves only to concrete targets outside the callee box, or sets `backward: true`. When receipt evidence is missing or inconclusive (unanchored, callee-only, discarded return value, `any`/unresolved return type, ambiguous match, dynamic dispatch, or non-TypeScript code such as Rust or WGSL—including a shared call anchor that does not prove receipt), it stays `not-checked`. A `message` or `transfer` uses the worker channel `mN`. A `gpu` wire uses the host binding and the `frame:` graph:

- A Rust host binding must bind the consumer slot `@group(g) @binding(b)`. Host bindings are found as `binding: N`, `*_entry(N, …)` and `set_bind_group(G)` on the anchored `.rs` lines. A different binding or group is a `fault`.
- The producer and the consumer must share a `frame:` resource. The producer step writes it, and the consumer reads it at its slot. A different resource, or a texture format class that differs from the consumer's `texture_*<scalar>`, is a `fault`. Without a `frame:` link the flow is `not-checked`.
- A matching slot index alone never verifies a wire. Without a `.rs` host anchor the flow is `not-checked` (`no-host-binding`). TypeScript or JavaScript host anchors are `not-checked` (`host-binding-unsupported`).

When the types match but the flow cannot be checked, the arrow is `not-checked` with the detail `types match, flow not checked: <reason>`, and the check writes a WARN.

**Wire labels.** A wire's label on the PNG reads, in order: the marker badge, the authored `label`, any `convert:` text, and then `out → in` in short form. The click panel shows the full types, both endpoint ports, and both proofs.

**Backward wires.** `backward: true` marks a feedback loop that would run backwards (such as a `gpu` pass feeding a previous-frame resource back to an earlier box). A `gpu` arrow with a `toPort` is backward automatically when its target lane index is lower than its source lane index, or when both are in one lane and the target row number is lower. Set `backward: false` to opt out. No other arrow kind is backward unless it sets `backward: true`, and `return` arrows draw as their own wires and cannot set `backward: true`. A backward arrow with a target input is rendered on that input. The input shows a `↺ <from box title>` chip, followed by `, <label>` when the arrow has one and the arrow's proof status when it is non-verified. The arrow's evidence appears in that input's panel. An arrow without a target input is drawn as a wire.

**Bundling is opt-in.** By default each arrow keeps its own wire from its own output port to its own input port, even when several arrows join the same two boxes. Arrows bundle only when:

- the picture sets `bundle: true`, and two or more forward arrows join the same two boxes;
- the picture sets `bundle: auto`, or it is an overview with no `bundle` key, and four or more forward arrows join the same two boxes;
- arrows share `group: <name>` with the same `from` and `to`, two or more of them.

A bundle is labelled `N ports: a, b, c, +k`, and with a group `<group> · N ports: …`. Each non-verified member also shows its own proof status alongside its port or arrow label. Feedback arrows never bundle.

**Boundary tags.** A port whose value comes from outside the picture, or leaves it, carries a tag instead of a wire. `sourceTag` marks an input from outside (for example `CPU`), `toTag` marks an output that goes elsewhere, and `message` marks a worker channel crossing. A port with no wire in its picture and no tag is `unwired`. The check writes a WARN, `unwired port: no wire in this picture and no sourceTag/toTag/message boundary`. A WARN is not a FAIL: wire the port or tag it.

### Query anchors

For supported TypeScript and Rust facts, prefer `anchor: { at: head|base, query: <steps> }` over
substring matching. A query runs through the unified engine's `.one()` over the captured revision and resolves
to `file`, `line` and `endLine`. Comments and strings are skipped, aliased imports resolve to their targets,
and zero or several matches fail with the engine's per-step counts and relaxed counts so you see which step
to narrow (`at` defaults to `head` in single-revision reports; `query` cannot be combined with `file`, `lines`,
`symbol`, `within`, or `match`).

**Same-callee limit:** `query:` `.one()` cannot select between two calls to the **same** function inside one enclosing function (for example `foo('base')` and `foo('head')` on the same line) because `site` text excludes call arguments, even if the `QueryError` hint suggests narrowing by `text` — use `within` + `match` instead.
Keep text anchors for JavaScript and other inputs without a query provider.

**TypeScript example** (resolves an aliased call inside `encodeSpectrum`, ignoring any comment or string literal):

```yaml
anchor:
  at: head
  query:
    - [files, 'src/audio/**']
    - [declarations, { kind: function, name: encodeSpectrum }]
    - [sites, { kind: call, target: { name: beginRenderPass } }]
```

**Query tips for React/TSX and classes:**
- **JSX renders:** `sources({ kind: "calls" })` excludes JSX usages. Ask who renders a component with `sources({ kind: "jsx" })` (e.g. `[["files", "src/**"], ["declarations", { "name": "Dialog", "exported": true }], ["sources", { "kind": "jsx" }]]`); `sites({ kind: "jsx" })` lists every render site.
- **HOC-wrapped components (`export const Comp = observer(function Comp(...) {})`):** Both the outer variable and inner function share `name: "Comp"`; filter with `{ kind: "variable", exported: true }` so `.one()` resolves uniquely.
- **Class methods/fields:** `declarations()` returns top-level/class declarations only; chain `members` (`[["files", "src/Foo.ts"], ["declarations", { kind: "class", name: "Foo" }], ["members", { name: "bar" }]]`) to reach methods and properties.
- **Outgoing calls from a symbol:** `targets()` requires a `sites` step first (`[..., ["sites", { kind: "call" }], ["targets"]]`).

**Rust example** (resolves a function declaration span across lines, ignoring commented headers):

```yaml
anchor:
  at: head
  query:
    - [files, 'crates/render/src/**']
    - [declarations, { kind: function, name: encode_spectrum }]
```

**When to keep a text anchor (`within`/`match` or `lines` + `quote`):**

- **Listed languages without a grammar (Java, C/C++, …) and Markdown:** `archlens-report` wires TypeScript, Rust, WGSL, YAML declarations (`yaml()`), and tree-sitter queries for Python, Go, and Ruby. Listed languages without a grammar report `not collected` / `unknown`, and plain text files have no query provider, so keep `within`/`match` or `lines` + `quote` there.
- **Same-callee calls, resolved Rust/Python calls, and argument patterns:** `arch-engine` resolves Rust and Python `site:call` targets as syntactic `calls` relations, which support `query` target filters and `call` arrows. Unresolved calls remain explicit `not checked` relations. Go and Ruby have no call resolver yet, so generic name-only matches remain `not checked`. Individual call-argument shapes (such as `None, Some(terrain), None`) — plus duplicate same-callee TypeScript calls in one function — use `within` + `match`.
- **Sub-declaration slices** inside a single body where no distinct call or declaration entity exists.

### Anchors that survive edits: `within` and `match`

A literal `lines` goes stale when the code above it moves. Instead, name the code:

- `within: "<header snippet>"` selects exactly one brace-delimited block in `file`: the block that
  opens after the snippet, through its matching `}`. Rust, WGSL and TS/JS are supported. The scanner
  skips strings, char literals, Rust raw strings, nested TS template literals and comments, so a `{`
  inside them does not count. The body is the first `{` outside the parameter list `(...)`, index
  brackets, generics `<...>` and a TS return-type or type-predicate literal, so
  `function mix({ gain }: { gain: number }) {` selects the body, whether the header names the parameters
  or stops before them. A call header (`app.get`, `thread::spawn(`) selects its callback body: a `{`
  after `=>`, `)`, `|`, `async` or `move` inside the call's own brackets.
  Unsupported: a comparison written touching both operands (`a<b`) in a header reads as a generic.
- `match: "<substring>"` selects exactly one substring, inside the `within` block or in the whole file
  when there is no `within`.

Both take plain substrings, never regular expressions, and both replace `lines`. `file` is required,
and `symbol` cannot be combined with them. Zero or several matches FAIL, and the failure names the
colliding lines, so widen the snippet until it is unique:

```yaml
anchor: { file: src/audio/spectrum.rs, within: 'pub fn encode_spectrum(', match: 'begin_render_pass' }
```

### Single-revision reports

A report about one revision, such as a checked-in snapshot of an audio pipeline, declares `revision: <sha>`
in place of `baseRevision` and `headRevision`:

```yaml
format: archlens-report/1
revision: 4f1c2a9e0b7d...
title: Spectrum pass order
```

- `fingerprint` is optional; when given it is verified.
- Every anchor's `at` defaults to `head`.
- No diff output appears, since there is no change: the page and text omit +/- line lists, markers,
  badges, the "Also changed" list and the base..head agreement footer, and end with "check passed for <rev>".
- Run `check`, `render` and `facts` without `--base`, or with `--base` set to the same revision. A
  report that declares `revision` FAILS against a review that compares two different revisions.

## 4. Check & Proof Disclosure

```
archlens-report check --report change.report.yaml --repo REPO --base BASE --head HEAD --config trusted-config.json --render --out OUT
```

Fix every FAIL by changing the anchor, port contract, or marker, never by dropping the claim. Read every WARN: "names no message" on a message or transfer arrow means ArchLens did not confirm that channel; name the message or say so in the panel.

### Arrow & contract proof truth table

| Proof level | Meaning | Conditions |
|---|---|---|
| `verified-ts` | Verified by TypeScript | `call`/`construct` resolves inside `toBox` (concrete or interface owned by `toBox`), a `return` arrow's caller-side anchor resolves to a non-`void` call to `fromBox` whose return value is received, TS export/arity matches, or a port pair's producer type is assignable to its consumer type (compiler check) |
| `verified-message` | Verified worker channel | `message`/`transfer` arrow or port bound to validated `mN` |
| `ir-wgsl` | Verified by Naga IR 30.0.2 | WGSL port or `frame:` resource `@group`/`@binding`, stage, struct, or entry-point I/O matches Naga IR (including `wgsl.compose` preambles), or a WGSL port pair's Naga types and binding kinds match; WGSL `call` arrows stay `not-checked` |
| `syntactic-rust` | Syntactic Rust match | Scope-resolved Rust `calls` relations from `arch-engine` `site:call` sites, syntactic Rust `fn` signature (dashed stroke), a Rust port pair whose derived types match textually, or a `gpu` wire whose Rust host binding binds the consumer slot and whose `frame:` resource is the same at both ends |
| `syntactic-python` | Syntactic Python match | Scope-resolved Python `calls` relations from `arch-engine` `site:call` sites |
| `not-checked` | Honest unverified gap (`WARN`) | TS/Rust interface/method/callback dispatch outside `toBox`, unresolved `any`/import, missing provider/parse error or integrity limit, unbacked `return`/`gpu`/`message` without independent receipt/`frame:`/`mN` evidence (including Rust/WGSL `return` wires or discarded return values), authored/derived type-text difference (dotted caution stroke; **dispatch is never `fault`**), a port pair the compiler cannot settle, a cross-language wire, a `gpu` wire with no `.rs` host anchor or no `frame:` link, or types that match while the flow is unchecked (`types match, flow not checked`, WARN). Rust/Python call refusal reasons include `dispatch`, `ambiguous`, `unresolved`, `external`, `builtin`, `dynamic`, `star-import`, `reassigned`, and `conditional-import` |
| `fault` | Contradiction (`FAIL`) | Clean parse with 0 call sites at explicit `call` anchor, concrete external call outside `toBox` (or outside `fromBox` for `return`), a `return` arrow whose anchored call returns `void`/`never`, `backward: true` on a `return` arrow, missing TS export, wrong arity, WGSL binding/stage/write-to-readonly contradiction, `fromPort`/`toPort` mismatch, a port pair whose producer type is not assignable to its consumer type, WGSL scalar or texture/sampler mismatch, different `typeRef`s on ports the check cannot compare, or a `gpu` wire whose host binding or `frame:` resource contradicts its consumer slot or producer |

- **Omitted links:** Resolved internal TS `calls`/`constructs` between distinct drawn boxes that have no drawn arrow emit `WARN`, appear under each picture as `"Not drawn between drawn boxes"` in HTML, and appear under `omitted links between drawn boxes (<pic.id>):` in `report.txt`. (Rust/Python call links are not indexed for omitted links; WGSL call links are likewise not statically indexed. HTML and text outputs state these limits explicitly.)
- **Authored markers & footer counts:** Authored prose (`lead`, `terms`, `box.sub`, authored `arrow.label`, `lane.caption`, `empty`, `laneEmpty`, `also`, `note`) carries `.au` (`authored`) chips, and the footer reports exact per-level counts (`arrows`, `ports`, `frame accesses`, `omitted links`, `faults`, `not-checked reasons`) rather than a blanket pass claim.

## 5. Render and style rules

```sh
archlens-report check --report change.report.yaml --repo REPO --base BASE --head HEAD --config trusted-config.json --render --out OUT
```

- **Visual & writing rules:** Use only CSS variables from `src/visual-language/tokens.ts` / `tokens.css` (`--al-*`, never raw hex colours in CSS/SVG). Red (`--al-fault`) is reserved strictly for faults and hazards. Use neutral presentation titles and concise, plain technical prose for reader-facing writing.
- `check --render` and `render` refuse a failing report (unless `--preview-faults` is explicitly passed for diagnostic fault inspection, which still exits `1`) and write `report.html`, `diffs.html`, and `report.txt`. The outputs contain source; keep them private.

Run `archlens-report check` and include every premise from the config in `note`.

## 6. Merge-base drift check

When checking an assembled branch or release diff for unplanned cross-packet or cross-folder edges before export, capture one merge-base-pinned review and inspect its link deltas and diagram claims from the same output directory:

```sh
archlens-review --repo REPO --base BASE --head HEAD --merge-base --config trusted-config.json --out reviews/pr
archlens-pictures --report reviews/pr --view link-changes --out reviews/pr/pictures/link-changes
archlens-diagram --report reviews/pr
```

- `link-changes` (see [the view guide](../../docs/views.md)) highlights gained or lost runtime and type-only links between folders, upward links across condensation tiers, and new runtime cycles. It draws only folders with link changes; pass `--all-folders` for the full tree.
- `archlens-diagram` (see [linked diagrams](../../docs/linked-diagrams.md)) checks configured `diagrams.links` (or `--links` files) against head edges and reports unbacked arrows, omitted links, and overlapping box claims.
- Reuse `reviews/pr` in `archlens-report facts|check|render --review reviews/pr` so the capture runs only once.

## 7. Worked authoring loop

See [examples/authoring-loop](../../examples/authoring-loop/README.md) (qualified end-to-end through the CLIs by [tests/authoring-loop.test.cjs](../../tests/authoring-loop.test.cjs)) for a complete run derived from `template.report.yaml` and the synthetic audio-worker fixture: a draft report fails `archlens-report check` on a mismatched worker channel (and on a bad anchor), an unverified `call` arrow still passes honestly labelled `not checked yet`, the fixed report renders to HTML and text, and `archlens-diagram` flags an unsupported edge in a linked Mermaid diagram.

## Picture rows in Rust reports

Use `illustration` to show how an operation changes a visible detail. Keep one landmark in view across the row. Give `credit` for the images, then write `rows` in reading order. Choose numbered `steps` (1–4 pictures) or unnumbered `compare` (2–4) per row. Split longer sequences into titled rows. Optional `notes` each have a title and text.

Give each frame a `title`, `png` leaf name, `alt` describing the visible crop, a `caption` explaining the operation and `anchors`. Put the 1–3 lines to display first. All locations open together. Each anchor takes `file`, `lines` and optionally `quote`. A change requires `at: base` or `at: head` on each anchor. Copy the binding from `report facts`. Only the source locations and supplied quotes are checked. Explain an unavailable stage in a neighbouring caption or use prose if there are no pictures.

Use equal proportions or one row-wide `crop: [left, top, width, height]` in original pixels. **The whole file is embedded.** Remove private pixels first. Four pictures get about 294 px each at 1,240 CSS px. Check lettering at 255 px and repeat essential words in captions.

Supply a trusted directory outside the analysed roots with `--art DIR` on Rust `report render` or `report check --render`. Plain `report check` reads no art. See the [lighthouse walkthrough](../../examples/authoring/lighthouse/README.md) for the capture and both commands.

## Fact cards in Rust reports

Use `cards` for one to four authored stages when readers need to follow named values beside source. A row may have a `title`, a one-line `note`, and a `crop` only when every card has pictures. Each card has a nonblank `title` and `summary`, nonempty `facts`, and nonempty `anchors`. Every fact has a nonblank string `label` and `value`; labels are unique within the card. `fault` is an optional boolean that defaults to false. Cards either all provide both `png` and `alt`, or all omit them. Text-only cards load no art.

The checker aligns labels in first-seen order across the row and compares exact values only with the preceding card. A present value on the first card or an exact repeat is unchanged; a changed value gets `~`. A label appearing after it was absent is described as new, and a label absent from the current card is described as missing. Missing is never a fault. Fault is independent of change: a fact can be both changed and faulty. The `✕` fault mark takes visual precedence, while the text output preserves both statuses.

```yaml
revision: directory
illustration:
  credit: Original lighthouse study and local circuit breaker run.
  rows:
    - title: Circuit breaker transitions
      note: Local Node run of breaker.js with failure threshold 3 and 30 s cooldown.
      cards:
        - title: Cooldown elapsed
          summary: t = 31,000 ms · probe sent
          facts:
            - {label: State, value: half-open}
            - {label: Failures, value: "3 / 3"}
          anchors: [{file: breaker.js, lines: "19-20"}]
```

Copy a single-snapshot binding from `report facts`; `revision: directory` is for the example where both review sides capture the same source directory. ArchLens checks the report binding and cited source locations. It does not execute captured source or verify summaries and fact values against it. The example's local-run note describes author supplied fixture data, not activity by the report checker. See the [cards example](../../examples/authoring/lighthouse/cards.report.yaml) and the [Fact cards design guide](../../docs/design-system/pages/cards.md).
