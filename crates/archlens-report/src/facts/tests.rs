use super::changes::{ChangedLines, changed_lines, deletion_points, report_facts};
use super::procedures::{ProcedureAnchor, anchored_procedure};
use super::rust::MODULES_NOT_RECORDED;
use super::text::render_facts_text;
use archlens_core::ReviewViewsData;
use archlens_report_model::records::FlowSide;
use std::collections::BTreeSet;

// Recorded from `reportFacts` and `renderFactsText` of the TypeScript command.
const DATA: &str = r##"{"schemaVersion":1,"title":"t","note":"","inventoryComplete":true,"review":{"schemaVersion":1,"toolVersion":"v","title":"t","fingerprint":"f00","base":{"label":"aaa","revision":"aaa","diagnostics":[],"scope":"s","inventory":[],"metrics":{"files":0,"nodes":0,"edges":0,"calls":0,"resolvedCalls":0}},"head":{"label":"bbb","revision":"bbb","diagnostics":[],"scope":"s","inventory":[],"metrics":{"files":0,"nodes":0,"edges":0,"calls":0,"resolvedCalls":0}},"nodes":[],"edges":[],"files":[],"findings":[],"unknowns":{"base":[],"head":[]},"sources":{"base":{"src/w.ts":"one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\ntwelve\nthirteen\nfourteen\n","gone.py":"x\ny\n","old/a.ts":"a\n"},"head":{"src/w.ts":"one\n2\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\nthirteen\nfourteen\n","new/a.ts":"b\n","pkg/tsconfig.json":"{}","pkg/x.ts":"x\n"}},"summary":{"changedFiles":0,"formattingOnly":0,"changedSymbols":0,"addedEdges":0,"removedEdges":0,"impactedUnchanged":0},"limitations":[]},"artifacts":[{"path":"src/w.ts","status":"modified","category":"code"},{"path":"gone.py","status":"removed","category":"code"},{"path":"new/a.ts","status":"modified","category":"code","previousPath":"old/a.ts"},{"path":"pkg/x.ts","status":"added","category":"code"},{"path":"img.png","status":"modified","category":"binary"},{"path":"same.ts","status":"unchanged","category":"code"}],"execution":{"schemaVersion":1,"base":{"contexts":[{"id":"c1","label":"c1","kind":"browser-main","mode":"m","entryFile":"src/app.ts","entrySource":"e","location":{"file":"src/app.ts","line":2,"endLine":2,"column":1,"endColumn":1},"family":false}],"procedures":[{"id":"src/w.ts#run","symbolId":"src/w.ts#run@s","name":"run","file":"src/w.ts","kind":"callable","location":{"file":"src/w.ts","line":1,"endLine":6,"column":1,"endColumn":2}}],"reachable":[{"id":"r1","contextId":"c1","procedureId":"src/w.ts#run","via":"call","trigger":"t","location":{"file":"src/w.ts","line":1,"endLine":1,"column":1,"endColumn":1}}],"bindings":[],"events":[],"messages":[],"gaps":[],"complete":true,"converged":true,"passes":1},"head":{"contexts":[{"id":"c1","label":"c1","kind":"browser-main","mode":"m","entryFile":"src/app.ts","entrySource":"e","location":{"file":"src/app.ts","line":2,"endLine":2,"column":1,"endColumn":1},"family":false},{"id":"c2","label":"c2","kind":"worker","mode":"m","entryFile":"src/w.worker.ts","entrySource":"e","location":{"file":"src/w.worker.ts","line":2,"endLine":2,"column":1,"endColumn":1},"family":false}],"procedures":[{"id":"src/w.ts#run","symbolId":"src/w.ts#run@s","name":"run","file":"src/w.ts","kind":"callable","location":{"file":"src/w.ts","line":1,"endLine":6,"column":1,"endColumn":2}},{"id":"src/w.ts#inner","symbolId":"src/w.ts#inner@s","name":"inner","file":"src/w.ts","kind":"callable","location":{"file":"src/w.ts","line":2,"endLine":4,"column":3,"endColumn":8}},{"id":"src/w.ts#idle","symbolId":"src/w.ts#idle@s","name":"idle","file":"src/w.ts","kind":"callable","location":{"file":"src/w.ts","line":8,"endLine":9,"column":1,"endColumn":2}},{"id":"src/w.ts#<module>","symbolId":"src/w.ts#<module>@s","name":"<module>","file":"src/w.ts","kind":"module","location":{"file":"src/w.ts","line":1,"endLine":14,"column":1,"endColumn":1}}],"reachable":[{"id":"r1","contextId":"c1","procedureId":"src/w.ts#run","via":"call","trigger":"t","location":{"file":"src/w.ts","line":1,"endLine":1,"column":1,"endColumn":1}},{"id":"r3","contextId":"c2","procedureId":"src/w.ts#run","via":"call","trigger":"t","location":{"file":"src/w.ts","line":1,"endLine":1,"column":1,"endColumn":1}},{"id":"r2","contextId":"c2","procedureId":"src/w.ts#inner","fromProcedure":"src/w.ts#run","via":"call","trigger":"t","location":{"file":"src/w.ts","line":2,"endLine":2,"column":1,"endColumn":1}}],"bindings":[],"events":[{"id":"s","contextId":"c1","procedureId":"src/w.ts#run","kind":"send","location":{"file":"src/w.ts","line":3,"endLine":3,"column":1,"endColumn":1},"text":"x","payload":"P"}],"messages":[{"id":"m","sendId":"s","receiveId":"none","sourceContext":"c1","targetContext":"c2","channelId":"ch","movement":"clone","evidence":"e"}],"gaps":[{"id":"g1","code":"callback-unresolved","detail":"d","location":{"file":"src/w.ts","line":9,"endLine":9,"column":1,"endColumn":1}},{"id":"g2","code":"callback-unresolved","detail":"d","location":{"file":"src/w.ts","line":9,"endLine":9,"column":1,"endColumn":1}},{"id":"g3","code":"callback-contract-unknown","detail":"d"}],"complete":true,"converged":true,"passes":1}},"spans":{"head":{"schemaVersion":1,"connectorId":"c","facts":{"schemaVersion":1,"command":"bench","minTsUs":0,"maxTsUs":1,"processes":[],"threads":[{"pid":1,"tid":"gpu","name":"G"},{"pid":1.5,"tid":2}],"spans":[],"instants":[]},"checks":{"revision":{"status":"matched"},"content":{"status":"unchecked","kind":"none","matchedFiles":0,"mappedFiles":0},"presence":"present","schema":"ok","inputs":[{"kind":"k","presence":"present","path":"in.json"}],"missingInputs":[]},"statusLines":[]}},"gates":{"base":[{"schemaVersion":1,"connectorId":"c","facts":null,"checks":{"revision":{"status":"unknown"},"content":{"status":"unchecked","kind":"none","matchedFiles":0,"mappedFiles":0},"presence":"present","schema":"ok","inputs":[{"kind":"k","presence":"present","path":"in.json"}],"missingInputs":[]},"statusLines":[]}],"head":{"schemaVersion":1,"connectorId":"c","facts":{"schemaVersion":1,"totalGates":2,"passedGates":1,"failedGates":1,"gates":[{"id":"a","passed":true},{"id":"b","passed":false}]},"checks":{"revision":{"status":"matched"},"content":{"status":"unchecked","kind":"none","matchedFiles":0,"mappedFiles":0},"presence":"present","schema":"ok","inputs":[{"kind":"k","presence":"present","path":"in.json"}],"missingInputs":[]},"statusLines":[]}},"rust":{"head":{"revision":"bbb","workspaces":[],"crates":[{"id":"a","manifest":"Cargo.toml","line":1,"external":0}],"edges":[],"modules":[{"id":"a::m","crate":"a","target":"lib","path":["m"],"kind":"file","file":"m.rs","anchor":{"file":"lib.rs","line":1}}],"uses":[],"limits":[{"kind":"k","file":"f","line":2,"detail":"d"},{"kind":"k","file":"g","detail":"e"}]},"changes":[{"change":"added","key":"a > b","head":{"from":"a","to":"b","kind":"k","dependencyKind":"normal","anchor":{"file":"Cargo.toml","line":3}}}],"moduleChanges":[{"change":"removed","id":"a::m","base":{"id":"a::m","crate":"a","target":"lib","path":["m"],"kind":"file","file":"m.rs","anchor":{"file":"lib.rs","line":1}}}],"useChanges":[{"change":"moved","key":"u","base":{"from":"a::m","fromCrate":"a","to":"b::n","toCrate":"b","path":"b::n::X","anchor":{"file":"a.rs","line":4}},"head":{"from":"a::m","fromCrate":"a","to":"b::n","toCrate":"b","path":"b::n::X","anchor":{"file":"a.rs","line":4}}}]}}"##;
const TEXT: &str = r##"baseRevision: aaa
headRevision: bbb
fingerprint: f00
5 files changed, +3 −5
contexts at base: main (browser-main, entry src/app.ts, created at src/app.ts:2)
contexts at head: main (browser-main, entry src/app.ts, created at src/app.ts:2); w.worker (worker, entry src/w.worker.ts, created at src/w.worker.ts:2)
messages at base: 0
messages at head: 1
  m1 main -> w.worker clone  send src/w.ts:3  receive unknown
procedures whose context membership changed: 2 (contexts base -> head)
  [main] -> [main,w.worker]
    src/w.ts: run
  [-] -> [w.worker]
    src/w.ts: inner
changed files (status +added −deleted  contexts base -> head):
  code (3)
    M src/w.ts +1 −2  [main] -> [main,w.worker]
      head lines 2
      base lines 2, 12
    M new/a.ts (from old/a.ts) +1 −1  [-] -> [-]
      head lines 1
      base lines 1
    A pkg/x.ts +1 −0  [-] -> [-]
      head lines 1
  python (1)
    D gone.py +0 −2  [-] -> [-]
      base lines 1-2
  binary (1)
    M img.png changed, lines not computable  [-] -> [-]
analysis gaps:
  Python: call arrows are checked syntactically
  base: 0
  no root tsconfig.json at head; discovered nested tsconfig(s): pkg/tsconfig.json (pass --project <path> or set "project" in --config)
  head: 3 (callback-unresolved 2, callback-contract-unknown 1)
    callback-contract-unknown: functions passed to unresolved APIs get no context; name such APIs in execution.callbacks of the trusted config
    callables in changed files that no context reaches (their calls, and any worker they create, are not analysed):
      src/w.ts: idle
    sites in changed files whose function gets no context:
      src/w.ts:9 callback-unresolved
spans at base: none
spans at head: 0 spans, 0 instants from in.json (matched, command bench); threads: 1:gpu "G", 1.5:2
gates at base: unavailable (in.json; unknown)
gates at head: 1/2 passed (1 failed) from in.json (matched); gates: a, b
crates at base: No Cargo workspace captured at aaa
crates at head: 1 crates, 0 workspace edges, 1 modules, 0 local uses (a)
  limit k f:2: d
  limit k g: e
crate edge changes: 1
  added a > b Cargo.toml:3@head
module changes: 1
  removed a::m [file] lib.rs:1@base
use edge changes: 1
  moved a::m -> b::n (b::n::X) a.rs:4@base a.rs:4@head
"##;
const SINGLE_REVISION_TEXT: &str = r##"revision: bbb
fingerprint: f00
contexts at base: none
contexts at head: none
messages at base: 0
messages at head: 0
procedures whose context membership changed: 0 (contexts base -> head)
changed files (status +added −deleted  contexts base -> head):
  code (3)
    M src/w.ts +1 −2  [-] -> [-]
      head lines 2
      base lines 2, 12
    M new/a.ts (from old/a.ts) +1 −1  [-] -> [-]
      head lines 1
      base lines 1
    A pkg/x.ts +1 −0  [-] -> [-]
      head lines 1
  python (1)
    D gone.py +0 −2  [-] -> [-]
      base lines 1-2
  binary (1)
    M img.png changed, lines not computable  [-] -> [-]
analysis gaps:
  Python: call arrows are checked syntactically
  no execution analysis in this bundle: lanes and messages cannot be checked
spans at base: none
spans at head: 0 spans, 0 instants from in.json (matched, command bench); threads: 1:gpu "G", 1.5:2
gates at base: unavailable (in.json; unknown)
gates at head: 1/2 passed (1 failed) from in.json (matched); gates: a, b
crates at base: No Cargo workspace captured at bbb
crates at head: 1 crates, 0 workspace edges, 1 modules, 0 local uses (a)
  limit k f:2: d
  limit k g: e
crate edge changes: 1
  added a > b Cargo.toml:3@head
module changes: 1
  removed a::m [file] lib.rs:1@base
use edge changes: 1
  moved a::m -> b::n (b::n::X) a.rs:4@base a.rs:4@head
"##;

fn data() -> ReviewViewsData {
    serde_json::from_str(DATA).expect("a bundle")
}

#[test]
fn facts_text_matches_typescript_for_a_change() {
    assert_eq!(
        render_facts_text(&report_facts(&data()), None).unwrap(),
        TEXT
    );
}

#[test]
fn one_revision_without_execution_is_named_not_counted() {
    let mut data = data();
    data.review.base = data.review.head.clone();
    data.execution = None;
    assert_eq!(
        render_facts_text(&report_facts(&data), None).unwrap(),
        SINGLE_REVISION_TEXT
    );
}

#[test]
fn facts_stop_rather_than_count_unrecorded_modules_as_none() {
    let stops = |strip: fn(&mut archlens_core::RustGraphData)| {
        let mut data = data();
        strip(data.rust.as_mut().expect("rust"));
        let stopped = render_facts_text(&report_facts(&data), None).expect_err("stops");
        assert_eq!(stopped.0, MODULES_NOT_RECORDED);
    };
    stops(|rust| rust.head.as_mut().expect("head").modules = None);
    stops(|rust| rust.head.as_mut().expect("head").uses = None);
    stops(|rust| rust.module_changes = None);
    stops(|rust| rust.use_changes = None);
}

#[test]
fn a_quote_selects_the_innermost_procedure_only_when_it_occurs_once() {
    let mut data = data();
    let source = "function run() {\n  const inner = () => {\n    post(\"é\", \"é\");\n  };\n}\n";
    data.review
        .sources
        .head
        .insert("src/w.ts".to_owned(), source.to_owned());
    let facts = report_facts(&data);
    let selected = |quote| {
        let anchor = ProcedureAnchor {
            file: "src/w.ts",
            line: 1,
            end_line: 5,
            symbol: None,
            quote: Some(quote),
        };
        anchored_procedure(&facts, FlowSide::Head, anchor)
    };
    assert_eq!(
        selected("post(\"é\", \"é\")").as_deref(),
        Some("src/w.ts#inner")
    );
    assert_eq!(selected("run() {").as_deref(), Some("src/w.ts#run"));
    assert_eq!(selected("é"), None);
    assert_eq!(selected("nope"), None);
}

#[test]
fn changed_lines_and_deletion_points_follow_the_diff() {
    let data = data();
    let facts = report_facts(&data);
    let lines = |n: &[u32]| ChangedLines::Lines(n.iter().copied().collect());
    assert_eq!(
        changed_lines(&facts, FlowSide::Base, "src/w.ts"),
        lines(&[2, 12])
    );
    assert_eq!(
        changed_lines(&facts, FlowSide::Head, "src/w.ts"),
        lines(&[2])
    );
    assert_eq!(
        changed_lines(&facts, FlowSide::Head, "pkg/x.ts"),
        ChangedLines::All
    );
    assert_eq!(
        changed_lines(&facts, FlowSide::Head, "img.png"),
        ChangedLines::Unknown
    );
    assert_eq!(
        deletion_points(&facts, "src/w.ts"),
        BTreeSet::from([11, 12])
    );
    // Rows of the two hunks, far enough apart to stay separate sections.
    let sections: Vec<usize> = facts.changed[0].sections.iter().map(Vec::len).collect();
    assert_eq!(sections, [6, 6]);
}
