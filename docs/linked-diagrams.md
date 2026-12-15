# Linked diagrams

A links file ties each box of a hand-written Mermaid diagram to code and states what each arrow claims. `archlens-review` checks those claims against the head revision's capture and graph and writes the result to the optional `diagrams` section of the review. `archlens-diagram` prints that result as compact agent text. There is no viewer yet.

```sh
node dist/cli/review.js --repo /path/to/project --head HEAD \
  --config trusted-config.json --links docs/engine.links.yaml --out reviews/head
node dist/cli/diagram.js --report reviews/head                       # list diagrams
node dist/cli/diagram.js --report reviews/head --diagram engine       # overview
node dist/cli/diagram.js --report reviews/head --diagram engine --box UnitLayer
```

Links files inside the repository are found by `diagrams.links` patterns in trusted configuration and are read from the capture, so a change to them is reviewed like any other file. `--links` adds local files from outside the repository. A diagram's id is its links file name without `.links.yaml`.

## Links file

```yaml
diagram: docs/architecture/engine/rendering-layers.md # Markdown in the capture
block: 2 # optional: 1-based Mermaid block; default is the first graph/flowchart block
moduleScope: [src/engine/layers/**] # files no box covers are counted inside it
boxes:
    Screen: { files: [src/engine/screens/**] } # path patterns
    LayerBase: { files: [src/engine/utils/layer/Layer.ts], symbols: [Layer] } # symbols: expected declarations
    Core: { symbols: [Engine] } # a declaration box: the declaration and its members
    PixiContainer: { packages: [pixi.js] }
    ZIndexing: { note: z-index math lives in Layer.ts } # concept box: no code
arrows:
    LayerBase -> TerrainLayer: extends
    LayersOrder -> ZIndexing: { purpose: computes z-order }
```

Box ids are the Mermaid node ids. A symbol is a qualified declaration name, or `path#Name` when the name is not unique. Patterns use Minimatch (braces, globstars); an entry starting with `!` excludes its matches from the whole list, in any order. This is the pnpm-workspace dialect, not the `*`/`**`/`?` dialect of other `Config` globs; the section's `matcher` field records the version and options.

Links files discovered in the captured repository are claims. Malformed YAML in those files is recorded as a diagram problem and does not stop the review. Valid local files passed with `--links` are accepted; malformed ones stop that invocation. For manifest inputs, see the [connector guide](connectors.md#manifests-and-cli-flags). Unknown keys, unknown arrow kinds and boxes or arrows that are not drawn are listed as problems; premise keys such as `foldHelpers` are ignored.

The reader covers the Mermaid subset sample project's diagrams use: `graph`/`flowchart` with a direction, `id`, `id[label]` and the other bracket shapes, quoted labels, `-->`, `-->|label|`, `-- label -->` and chains. Every other line (subgraphs, styles, dotted or thick arrows, `&`) is reported as not read with its line number. The maintained Langium parser has no flowchart grammar, and the `mermaid` package's parser needs a DOM.

## Arrow checks

Only production code counts: edges from tests and generated files are ignored. An arrow without a claim is checked as `uses` and marked `kind?` in agent text.

| Claim     | Backed by edges from the source box to the target box                      |
| --------- | -------------------------------------------------------------------------- |
| `uses`    | call, construct, reference, import, reexport, jsx                          |
| `types`   | type-import, type-reference                                                |
| `creates` | construct                                                                  |
| `extends` | heritage in either direction; `codeDirection` says which box extends which |
| `message` | an execution-analysis worker/port route between files of the two boxes     |
| `purpose` | nothing: free text                                                         |

**Backed** carries edge and site counts and sample sites. **No captured edge** carries the edges running the opposite way ("drawn against the dependency") and edges of other kinds; the source box's unresolved calls are its gaps, since a missing edge may be an analysis limit. **Not checkable** covers concept boxes, boxes without links, free-text purposes and `message` arrows with no route found, because custom channels are not reconstructed.

Code links between two boxes that no drawn arrow pictures are **omitted links**, counted per box pair. An `extends` arrow pictures both directions between its boxes, since the author may draw inheritance either way. A pair is folded when it is type-only and runs child to parent, meaning the target reaches the source through drawn arrows. Runtime links into a hub stay visible. A file matched by two boxes, or a package claimed by two boxes, is listed under overlaps and assigned to neither.

## Premises

Premises change what is counted, so they come only from trusted configuration and are printed with every overview:

```json
{
    "diagrams": {
        "links": ["docs/**/*.links.yaml"],
        "workerCopies": [
            { "directory": "src/workerCore/generated", "sourceRoot": "src", "separator": "_", "suffixes": [".schema"] }
        ],
        "helperFolds": { "packages": ["mobx", "pixi.js"], "files": ["src/utils/**"] }
    }
}
```

A worker copy's file name is decoded by reading each separator as `/` or as itself. The copy maps to its source only when exactly one decoding names a captured, non-generated code file. An edge into a mapped copy counts toward the source file's box and is reported as via worker copy. Copies with no match, or several, are listed as unmapped, and edges into them are summarised as `generated, unmapped`. Edges into helper folds are summarised per target. A box claim wins over a helper fold.

## Agent text

`src/diagram/encode.ts` is a pure function of the resolved section; its interface admits other encoders. The header names the capture revision, the links file hash and the encoder version, for example `<!-- archlens:diagram id="engine" slice="overview" rev="f0b8033bebde" links="sha256:1a2b3c4d5e6f" encoder="compact-text/1" -->`. Empty categories are omitted.
