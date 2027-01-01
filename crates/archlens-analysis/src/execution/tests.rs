use crate::extension_normaliser::{
    EntityFileIndex, ExecutionDomain, ExtensionNormaliser, engine_location,
};
use archlens_engine::to_engine_snapshot;
use archlens_lang_ts::{collect_typescript_evidence_compact, to_ts_program_input};
use archlens_tsrs::TsProgram;
use archlens_types::{Config, Snapshot};

use super::extract::extract_configured_execution;
use super::html::html_module_scripts;
use super::options::ExecutionOptions;
use super::syntax::normalize_ws_truncated;

/// The structured-clone messages of a run where `a.ts` transfers `[d.port1, c.port1]`: whether
/// `hear`, set on `e.ports[port]`, receives one, and the channel's number.
fn heard_on(port: usize, sender: &str) -> Vec<(bool, String)> {
    let main = format!(
        "const w = new Worker(new URL('./w.ts', import.meta.url), {{ type: 'module' }});\n\
             const c = new MessageChannel(), d = new MessageChannel();\n\
             w.postMessage(0, [d.port1, c.port1]);\n\
             {sender}.port2.postMessage('one');\n"
    );
    let worker = format!(
        "onmessage = (e) => {{ e.ports[{port}].onmessage = hear; }};\nfunction hear() {{}}\n"
    );
    let snapshot = Snapshot {
        files: [("a.ts".into(), main), ("w.ts".into(), worker)].into(),
        ..Default::default()
    };
    let engine = to_engine_snapshot(&snapshot, &Config::default());
    let program = TsProgram::open(&to_ts_program_input(&engine, None, true)).unwrap();
    let entries = serde_json::json!({"entries": [{"file": "a.ts", "kind": "browser-main"}]});
    let options = ExecutionOptions::from_config(Some(&entries)).unwrap();
    let execution = program.with_session(|session| {
        let evidence =
            collect_typescript_evidence_compact(session, &engine, Vec::new(), None, Vec::new())
                .unwrap()
                .evidence;
        extract_configured_execution(session, &engine, &evidence, &options)
    });
    assert!(execution.gaps.is_empty(), "{:?}", execution.gaps);
    execution
        .messages
        .iter()
        .filter(|m| m.movement == "structured-clone-request")
        .map(|m| {
            let heard = m.receive_id.contains("w.ts#function:hear");
            (heard, m.channel_id[m.channel_id.len() - 2..].to_string())
        })
        .collect()
}

/// Expected values from `src/execution/`: `e.ports[n]` is the n-th port of the transfer
/// list, so the second channel's port comes first and its `port2` reaches `ports[0]`.
#[test]
fn transferred_ports_keep_the_order_of_the_transfer_list() {
    assert_eq!(
        (heard_on(0, "d"), heard_on(1, "c")),
        (
            vec![(true, "|1".to_string())],
            vec![(true, "|0".to_string())]
        )
    );
}

#[test]
fn source_text_is_collapsed_and_cut_as_javascript_does() {
    assert_eq!(
        normalize_ws_truncated("\u{feff}a\u{85}b\n\t", 9),
        " a\u{85}b "
    );
    assert_eq!(normalize_ws_truncated("é😀😀x", 5), "é😀😀");
}

#[test]
fn html_module_scripts_matches_js_non_unicode_regexes() {
    let false_close = "<script>const s = \"</\u{017f}cript><script type='module' src='./fake.js'></script>\";</script>";
    assert!(html_module_scripts(false_close).is_empty());
    let non_ascii_tag = "<scripté type=\"module\" src=\"./a.js\"></script>";
    assert_eq!(
        html_module_scripts(non_ascii_tag)
            .into_iter()
            .map(|m| m.src)
            .collect::<Vec<_>>(),
        ["./a.js"]
    );
    let bom_ws = "<script\u{feff}type=\"module\" src=\"./a.js\"></script>";
    assert_eq!(
        html_module_scripts(bom_ws)
            .into_iter()
            .map(|m| m.src)
            .collect::<Vec<_>>(),
        ["./a.js"]
    );
}

#[test]
fn worker_entry_url_only_ignores_type_only_declarations() {
    let run = |main: &str, extra: Option<(&str, &str)>| {
        let mut files = std::collections::BTreeMap::from([
            ("a.ts".into(), main.into()),
            ("w.ts".into(), "self.onmessage = () => {};\n".into()),
        ]);
        if let Some((path, content)) = extra {
            files.insert(path.into(), content.into());
        }
        let snapshot = Snapshot {
            files,
            ..Default::default()
        };
        let engine = to_engine_snapshot(&snapshot, &Config::default());
        let program = TsProgram::open(&to_ts_program_input(&engine, None, true)).unwrap();
        let entries = serde_json::json!({"entries": [{"file": "a.ts", "kind": "browser-main"}]});
        let options = ExecutionOptions::from_config(Some(&entries)).unwrap();
        program.with_session(|session| {
            let evidence =
                collect_typescript_evidence_compact(session, &engine, Vec::new(), None, Vec::new())
                    .unwrap()
                    .evidence;
            extract_configured_execution(session, &engine, &evidence, &options)
        })
    };

    let base = "const w = new Worker(new URL('./w.ts', import.meta.url), { type: 'module' });\n\
                    w.postMessage('hi');\n";
    let with_iface = run(
        base,
        Some(("libs/url.d.ts", "interface URL { href: string; }\n")),
    );
    assert!(
        with_iface
            .contexts
            .iter()
            .any(|c| c.kind == "dedicated-worker"),
        "interface URL does not shadow the runtime global"
    );
    assert!(
        !with_iface
            .gaps
            .iter()
            .any(|g| g.code == "worker-entry-unresolved"),
        "interface URL should not produce worker-entry-unresolved"
    );

    for (label, decl) in [
        (
            "class URL",
            "class URL { constructor(_u: string, _b?: string) {} }\n",
        ),
        ("const URL", "const URL = class {};\n"),
    ] {
        let shadowed = run(&format!("{decl}{base}"), None);
        assert!(
            shadowed
                .gaps
                .iter()
                .any(|g| g.code == "worker-entry-unresolved"),
            "{label} must leave the worker entry unresolved"
        );
        assert!(
            !shadowed
                .contexts
                .iter()
                .any(|c| c.kind == "dedicated-worker"),
            "{label} must not spawn a dedicated-worker context"
        );
    }
}

#[test]
fn static_block_runs_before_later_static_field() {
    let main = "class Boot {\n\
                        static { new Worker(new URL('./a.ts', import.meta.url)); }\n\
                        static second = new Worker(new URL('./b.ts', import.meta.url));\n\
                    }\n";
    let files = std::collections::BTreeMap::from([
        ("main.ts".into(), main.into()),
        ("a.ts".into(), "self.onmessage = () => {};\n".into()),
        ("b.ts".into(), "self.onmessage = () => {};\n".into()),
    ]);
    let snapshot = Snapshot {
        files,
        ..Default::default()
    };
    let engine = to_engine_snapshot(&snapshot, &Config::default());
    let program = TsProgram::open(&to_ts_program_input(&engine, None, true)).unwrap();
    let entries = serde_json::json!({
        "entries": [{ "file": "main.ts", "kind": "browser-main" }],
        "maxContexts": 2
    });
    let options = ExecutionOptions::from_config(Some(&entries)).unwrap();
    let execution = program.with_session(|session| {
        let evidence =
            collect_typescript_evidence_compact(session, &engine, Vec::new(), None, Vec::new())
                .unwrap()
                .evidence;
        extract_configured_execution(session, &engine, &evidence, &options)
    });
    let workers: Vec<&str> = execution
        .contexts
        .iter()
        .filter(|c| c.kind == "dedicated-worker")
        .map(|c| c.entry_file.as_str())
        .collect();
    assert_eq!(workers, vec!["a.ts"], "gaps: {:?}", execution.gaps);
    assert!(
        execution.gaps.iter().any(|g| g.code == "context-limit"),
        "expected context-limit gap for second worker: {:?}",
        execution.gaps
    );
}

fn before_m1_entity(
    id: &str,
    subkind: Option<&str>,
    name: Option<&str>,
    qualified_name: Option<&str>,
    line: u32,
) -> archlens_types::ts_types::EngineEntity {
    use archlens_types::ts_types::{EngineEntity, EngineLocation};
    let kind = match subkind {
        None => "module",
        Some("class" | "function") => "declaration",
        Some(_) => "member",
    };
    EngineEntity {
        id: id.into(),
        kind: kind.into(),
        subkind: subkind.map(ToString::to_string),
        provider: "typescript".into(),
        name: name.map(ToString::to_string),
        qualified_name: qualified_name.map(ToString::to_string),
        exported: None,
        location: EngineLocation {
            file: "a.ts".into(),
            line,
            column: 1,
            end_line: Some(line),
            end_column: Some(2),
        },
        certainty: "syntax".into(),
        text: None,
        attrs: None,
    }
}

fn before_m1_location(line: u32) -> archlens_core::model::Location {
    archlens_core::model::Location {
        file: "a.ts".into(),
        line,
        end_line: line,
        column: 1,
        end_column: Some(2),
        start: None,
        end: None,
    }
}

fn before_m1_contains(from: &str, to: &str) -> archlens_types::ts_types::EngineRelation {
    use archlens_types::ts_types::{EngineLocation, EngineRelation};
    EngineRelation {
        kind: "contains".into(),
        from: from.into(),
        to: Some(to.into()),
        to_text: None,
        external: None,
        site: None,
        provider: "typescript".into(),
        location: EngineLocation {
            file: "a.ts".into(),
            line: 1,
            column: 1,
            end_line: Some(1),
            end_column: Some(2),
        },
        certainty: "syntax".into(),
        resolved: true,
        attrs: None,
    }
}

#[test]
fn before_m1_execution_index_keeps_file_owner_tie_duplicate_and_namespace_cases() {
    let entities = [
        before_m1_entity("module", None, None, None, 1),
        before_m1_entity("owner", Some("class"), Some("Owner"), Some("Owner"), 2),
        before_m1_entity(
            "stored-run",
            Some("method"),
            Some("run"),
            Some("Owner.run"),
            3,
        ),
        before_m1_entity("stored-run", Some("method"), None, Some("Owner.run"), 3),
        before_m1_entity(
            "property-run",
            Some("property"),
            Some("run"),
            Some("Owner.run"),
            5,
        ),
        before_m1_entity(
            "other-owner",
            Some("class"),
            Some("Other"),
            Some("Other"),
            6,
        ),
        before_m1_entity("other-run", Some("method"), Some("run"), None, 7),
        before_m1_entity("module-run", Some("method"), Some("run"), None, 8),
        before_m1_entity(
            "nameless-prefix",
            Some("method"),
            None,
            Some("Orphan.go"),
            9,
        ),
    ];
    let relations = [
        before_m1_contains("owner", "stored-run"),
        before_m1_contains("owner", "property-run"),
        before_m1_contains("other-owner", "other-run"),
        before_m1_contains("module", "module-run"),
    ];
    let index = EntityFileIndex::<ExecutionDomain>::new(&entities, &relations);

    assert_eq!(
        index
            .declaration_for("a.ts#file", None)
            .map(|item| item.id.as_str()),
        Some("module")
    );
    assert_eq!(
        index
            .declaration_for("a.ts#method:Owner.run", Some(&before_m1_location(3)))
            .map(|item| item.name.as_deref()),
        Some(Some("run"))
    );
    assert_eq!(
        index
            .declaration_for("a.ts#property:Owner.run", None)
            .map(|item| item.id.as_str()),
        Some("property-run")
    );
    assert_eq!(
        index
            .declaration_for("a.ts#method:Other.run", None)
            .map(|item| item.id.as_str()),
        Some("other-run")
    );
    assert_eq!(
        index
            .declaration_for("a.ts#method:<class@1:0>.run", None)
            .map(|item| item.id.as_str()),
        Some("module-run")
    );
    assert_eq!(index.declaration_for("a.ts#method:Orphan.go", None), None);
    assert_eq!(
        ExtensionNormaliser::<ExecutionDomain>::extension_id("context", "same"),
        "typescript:extension:archlens.execution.context:same"
    );
}

#[test]
fn before_m1_execution_missing_target_keeps_its_local_limit_registration() {
    let location = before_m1_location(5);
    let mut normaliser = ExtensionNormaliser::<ExecutionDomain>::new();
    let engine_location = engine_location(&location);
    super::relations::link(
        &mut normaliser,
        "source",
        "context",
        None,
        "calls",
        &engine_location,
        "syntax",
    );
    let output = normaliser.finish();
    let scopes = &output.limit_scopes;

    assert!(output.entities.is_empty());
    assert!(output.relations.is_empty());
    assert_eq!(output.limits.len(), 1);
    assert_eq!(
        output.limits[0].detail,
        "Execution calls target is not registered for this captured snapshot."
    );
    let scope: serde_json::Value = serde_json::from_str(scopes[0].as_deref().unwrap()).unwrap();
    assert_eq!(
        scope,
        serde_json::json!({
            "families": ["extension:context", "relation:extension-link"],
            "paths": ["a.ts"],
            "subjects": ["source"]
        })
    );
}
