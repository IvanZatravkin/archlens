use super::outcome::{Fail, Outcome};
use super::read::{arg, field, out, replay};
use archlens_core::runtime::model::*;
use archlens_runtime::runtime::facts::*;
use indexmap::{IndexMap, IndexSet};
use serde_json::{Value, json};

fn graph(g: &RuntimeCapturedGraph) -> Value {
    let mut out =
        json!({ "capturedFiles": g.captured_files, "fileImportLinks": g.file_import_links });
    if let Some(revision) = &g.head_revision {
        out["headRevision"] = json!(revision);
    }
    if let Some(sources) = &g.sources_head {
        out["sourcesHead"] = json!(sources);
    }
    if let Some(hashes) = &g.file_hashes {
        out["fileHashes"] = json!(hashes);
    }
    out
}

fn label<'a>(callback: &'a Value) -> impl Fn(&str) -> String + 'a {
    move |file| {
        replay(callback, json!([file]))
            .as_str()
            .unwrap_or_default()
            .to_string()
    }
}

fn analyze(input: &Value) -> Outcome {
    let g = &input["graph"];
    let folder_of = label(&g["folderOf"]);
    let subfolder_of = label(&g["subfolderOf"]);
    let lookup = |bundle: &str, line: u32, column: u32| -> Option<SourceMapLookupEntry> {
        let found = replay(&input["sourceMapLookup"], json!([bundle, line, column]));
        serde_json::from_value(found).expect("a source map entry")
    };
    let captured: RuntimeCapturedGraph = RuntimeCapturedGraph {
        captured_files: field::<IndexSet<String>>(g, "capturedFiles")?,
        file_import_links: field(g, "fileImportLinks")?,
        folder_of: (!g["folderOf"].is_null()).then_some(&folder_of as &dyn Fn(&str) -> String),
        subfolder_of: (!g["subfolderOf"].is_null())
            .then_some(&subfolder_of as &dyn Fn(&str) -> String),
        head_revision: field(g, "headRevision")?,
        sources_head: field::<Option<IndexMap<String, String>>>(g, "sourcesHead")?,
        file_hashes: field(g, "fileHashes")?,
    };
    analyze_runtime_profile(RuntimeAnalyzeInput {
        cpu_profile: field(input, "cpuProfile")?,
        coverage: field(input, "coverage")?,
        bundles: field(input, "bundles")?,
        source_map_lookup: &lookup,
        graph: captured,
        source_root: field(input, "sourceRoot")?,
        profile_revision: field(input, "profileRevision")?,
        command: field(input, "command")?,
        chrome_version: field(input, "chromeVersion")?,
        folder_depth: field(input, "folderDepth")?,
        status_lines: field::<Option<Vec<String>>>(input, "statusLines")?.unwrap_or_default(),
    })
    .map_err(Fail::from)
    .and_then(out)
}

pub(super) fn call(name: &str, a: &[Value]) -> Option<Outcome> {
    let run = || -> Outcome {
        match name {
            "defaultRuntimeFolderOf" => {
                out(default_runtime_folder_of(&arg::<String>(a, 0)?, arg(a, 1)?))
            }
            "buildRuntimeGraphContext" => {
                let data = arg(a, 0)?;
                let folder_of = label(a.get(2).unwrap_or(&Value::Null));
                let subfolder_of = label(a.get(4).unwrap_or(&Value::Null));
                let has = |i: usize| a.get(i).is_some_and(|v| v.get("$fn").is_some());
                let side = arg::<Option<String>>(a, 3)?.unwrap_or_else(|| "head".into());
                let built = build_runtime_graph_context(
                    &data,
                    has(2).then_some(&folder_of as &dyn Fn(&str) -> String),
                    &side,
                    has(4).then_some(&subfolder_of as &dyn Fn(&str) -> String),
                );
                Ok(graph(&built).into())
            }
            "matchScriptUrl" => {
                let bundles: Vec<RuntimeBundleSpec> = arg(a, 1)?;
                let found = match_script_url(&arg::<String>(a, 0)?, &bundles);
                // TypeScript returns the caller's own object, extra fields and all.
                let index = found.and_then(|f| bundles.iter().position(|b| std::ptr::eq(b, f)));
                Ok(index.map_or(Value::Null, |i| a[1][i].clone()).into())
            }
            "resolveOriginalSource" => {
                let found = resolve_original_source(
                    &arg::<String>(a, 0)?,
                    &arg(a, 1)?,
                    arg::<Option<String>>(a, 2)?.as_deref(),
                );
                Ok(match found {
                    SourceResolution::Captured { file } => {
                        json!({ "kind": "captured", "file": file })
                    }
                    SourceResolution::Ambiguous { raw_source } => {
                        json!({ "kind": "ambiguous", "rawSource": raw_source })
                    }
                    SourceResolution::External => json!({ "kind": "external" }),
                }
                .into())
            }
            "analyzeRuntimeProfile" => analyze(&a[0]),
            _ => Err(Fail::Harness("unknown".into())),
        }
    };
    [
        "defaultRuntimeFolderOf",
        "buildRuntimeGraphContext",
        "matchScriptUrl",
        "resolveOriginalSource",
        "analyzeRuntimeProfile",
    ]
    .contains(&name)
    .then(run)
}
