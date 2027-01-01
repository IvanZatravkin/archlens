use super::*;

#[test]
fn text_is_what_typescript_writes() {
    let data: DiagramsData = serde_json::from_str(
        r###"{"schemaVersion":1,"label":"work","revision":"sha256:0123456789abcdef","matcher":"m",
"premises":{"workerCopies":[{"directory":"gen","sourceRoot":"src","separator":"_","mapped":2,"unmapped":[{"file":"gen/x","candidates":[]}]}],"helperFolds":{"packages":["p"],"files":["src/u.ts"]}},
"diagrams":[{"id":"d","links":{"path":"d.yml","origin":"capture","hash":"sha256:fedcba9876543210"},
"scope":{"patterns":["src/**"],"files":9,"uncovered":["src/a/1.ts","src/a/2.ts","src/a/3.ts","src/b/1.ts","src/c.ts"]},
"boxes":[{"id":"A","label":"Ay","kind":"files","patterns":[],"packages":[],"note":"","files":["src/x.ts"],"tests":1,"generated":2,"symbols":[{"name":"f","status":"ambiguous","site":{"file":"src/x.ts","line":3}},{"name":"g","status":"missing"}],"top":[{"name":"f","file":"src/x.ts","incoming":4}],"unresolvedCalls":2},
{"id":"P","label":"Pkg","kind":"package","patterns":[],"packages":["a","b"],"files":[],"tests":0,"generated":0,"symbols":[],"top":[],"unresolvedCalls":0}],
"arrows":[{"from":"A","to":"P","line":1,"kind":"extends","stated":true,"purpose":"why","status":"backed","codeDirection":"reverse","edges":3,"sites":3,"kinds":["extends"],"viaCopies":1,"samples":[{"file":"src/x.ts","line":1},{"file":"src/y.ts","line":2}]},
{"from":"P","to":"A","line":2,"kind":"uses","stated":false,"status":"no-edge","opposite":{"edges":3,"kinds":["calls","imports"]},"reason":"r","edges":0,"sites":0,"kinds":[],"viaCopies":0,"samples":[]},
{"from":"A","to":"A","line":3,"kind":"uses","stated":true,"status":"not-checkable","edges":0,"sites":0,"kinds":[],"viaCopies":0,"samples":[]}],
"omitted":[{"from":"A","to":"P","edges":2,"sites":2,"kinds":["calls","imports"],"viaCopies":1,"samples":[],"typeOnly":false,"childToParent":false,"folded":false},
{"from":"P","to":"A","edges":1,"sites":1,"kinds":["type"],"viaCopies":0,"samples":[{"file":"p.ts","line":7}],"typeOnly":true,"childToParent":true,"folded":true}],
"overlaps":[{"file":"src/o.ts","boxes":["A","P"]}],"helpers":[{"target":"src/u.ts","edges":5}],"notRead":[{"line":4,"text":"style x"}],"problems":["bad"]}]}"###,
    )
    .unwrap();
    let d = &data.diagrams[0];
    assert_eq!(
        COMPACT_TEXT.overview(&data, d),
        r###"<!-- archlens:diagram id="d" slice="overview" rev="0123456789ab" links="sha256:fedcba987654" encoder="compact-text/1" -->
## Diagram d (no diagram read @ 0123456789ab)
- **Boxes (2)**: A(1f +1t), P=[pkg:a|b]
- **Backed (1/3)**: A->P extends "why"[3 1 via worker copy] (P extends A)
- **No captured edge**: P->A uses? (0; 3 opposite: calls/imports; r)
- **Not checkable**: A->A uses (undefined)
- kind? = not stated in the links file; checked as uses
- **Omitted links (2 pairs; 1 type-only child-to-parent folded)**: A->P[2 calls/imports, 1 via worker copy]
- **Uncovered in src/** (5/9 prod files)**: a/**(3f), b/1.ts, c.ts
- **Matched by several boxes (unassigned)**: src/o.ts{A|P}
- **Gaps: unresolved calls**: A 2
- **Folded helpers**: src/u.ts[5]
- **Premises (trusted configuration)**: worker copies gen -> src (2 mapped, 1 unmapped), helper folds p src/u.ts
- **Mermaid not read**: L4 `style x`
- **Links problems**: bad"###
    );
    for (i, expected) in [
        r###"<!-- archlens:diagram id="d" slice="box:A" rev="0123456789ab" links="sha256:fedcba987654" encoder="compact-text/1" -->
## Box A "Ay" (d @ 0123456789ab)
- **Covers**: files -> 1 prod files (+1 tests) (+2 generated)
- **Files**: src/x.ts
- **Declarations**: f@src/x.ts:3 ambiguous, g missing
- **Most used from other boxes**: f[4]
- **Arrows out**: A->P extends "why"[3 1 via worker copy] (P extends A): src/x.ts:1 src/y.ts:2, A->A uses (undefined)
- **Arrows in**: P->A uses? (0; 3 opposite: calls/imports; r), A->A uses (undefined)
- **Omitted out**: A->P[2 calls/imports, 1 via worker copy]
- **Omitted in**: P->A[1 type] folded: p.ts:7
- **Gaps**: 2 unresolved calls"###,
        r###"<!-- archlens:diagram id="d" slice="box:P" rev="0123456789ab" links="sha256:fedcba987654" encoder="compact-text/1" -->
## Box P "Pkg" (d @ 0123456789ab)
- **Covers**: package a, b
- **Arrows out**: P->A uses? (0; 3 opposite: calls/imports; r)
- **Arrows in**: A->P extends "why"[3 1 via worker copy] (P extends A): src/x.ts:1 src/y.ts:2
- **Omitted out**: P->A[1 type] folded: p.ts:7
- **Omitted in**: A->P[2 calls/imports, 1 via worker copy]"###,
    ]
    .into_iter()
    .enumerate()
    {
        assert_eq!(COMPACT_TEXT.r#box(&data, d, &d.boxes[i]), expected);
    }
}
