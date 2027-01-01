use std::fs;
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;

use super::blobs::Resolver;
use super::outcome::{Answer, Case, Fail, Outcome};
use serde_json::{Value, json};

fn dispatch(
    module: &str,
    name: &str,
    args: &mut [Value],
    warm: &[(String, Option<u32>)],
) -> Option<Outcome> {
    #[cfg(not(feature = "any-adapter"))]
    let _ = (name, args);
    #[cfg(not(any(feature = "runtime-join", feature = "pictures-facts")))]
    let _ = warm;
    match module {
        #[cfg(feature = "runtime-validate")]
        "runtime/validate" => super::runtime_validate::runtime_validate(name, args),
        #[cfg(feature = "runtime-facts")]
        "runtime/facts" => super::facts::call(name, args),
        #[cfg(feature = "runtime-delta")]
        "runtime/delta" => super::delta::call(name, args),
        #[cfg(feature = "runtime-join")]
        "runtime/join" => super::join::call(name, args, warm),
        #[cfg(feature = "workspace-folders")]
        "workspace/folders" => super::workspace::workspace_folders(name, args),
        #[cfg(feature = "workspace-history")]
        "workspace/history" => super::workspace::workspace_history(name, args),
        #[cfg(feature = "connectors-runtime")]
        "connectors/runtime" => super::connectors::connectors_runtime(name, args),
        #[cfg(feature = "diagram-config")]
        "diagram/config" => super::diagrams::diagram_config(name, args),
        #[cfg(feature = "connectors-checks")]
        "connectors/checks" => super::connectors::connectors_checks(name, args),
        #[cfg(feature = "connectors-validate")]
        "connectors/validate" => super::connectors::connectors_validate(name, args),
        #[cfg(feature = "connectors-registry")]
        "connectors/registry" => super::connectors::connectors_registry(name, args),
        #[cfg(feature = "connectors-istanbul-coverage")]
        "connectors/istanbul-coverage" => super::connectors::istanbul_coverage(name, args),
        #[cfg(feature = "connectors-git-history")]
        "connectors/git-history" => super::connectors::git_history(name, args),
        #[cfg(feature = "connectors-authored-diagrams")]
        "connectors/authored-diagrams" => super::diagrams::authored_diagrams(name, args),
        #[cfg(feature = "diagram-links")]
        "diagram/links" => super::diagrams::diagram_links(name, args),
        #[cfg(feature = "pictures-facts")]
        "pictures/facts" => super::pictures::pictures_facts(name, args, warm),
        #[cfg(feature = "pictures-font")]
        "pictures/font" => super::pictures::pictures_font(name, args),
        #[cfg(feature = "pictures-encode")]
        "pictures/encode" => super::pictures::pictures_encode(name, args),
        #[cfg(feature = "pictures-render")]
        "pictures/render" => super::pictures::pictures_render(name, args),
        #[cfg(feature = "pictures-verify")]
        "pictures/verify" => super::pictures::pictures_verify(name, args),
        #[cfg(feature = "summaries-facts")]
        "summaries/facts" => super::summaries::summaries_facts(name, args),
        #[cfg(feature = "summaries-encode")]
        "summaries/encode" => super::summaries::summaries_encode(name, args),
        #[cfg(feature = "diagram-encode")]
        "diagram/encode" => super::diagrams::diagram_encode(name, args),
        _ => None,
    }
}
/// The functions that take their report through `read::owned`.
fn reads_report(seam: &str) -> bool {
    seam.starts_with("pictures/facts.build")
        || [
            "summaries/facts.fromReview",
            "workspace/folders.folderOf",
            "workspace/folders.orderedChainedHistory",
        ]
        .contains(&seam)
}

fn answer(resolver: &mut Resolver, case: Case) -> Value {
    let Case {
        id,
        seam,
        args,
        warm,
    } = case;
    #[cfg(feature = "connectors-runtime")]
    if let Some(found) = super::blobs::located(resolver, &seam, &args) {
        return json!({ "id": id, "ok": found });
    }
    let mut args = match args
        .into_iter()
        .map(|a| match a.get("$review") {
            Some(_) if reads_report(&seam) => Ok(a),
            _ => resolver.resolve(a),
        })
        .collect::<Result<Vec<_>, _>>()
    {
        Ok(args) => args,
        Err(message) => return json!({ "id": id, "harness": message }),
    };
    let Some((module, name)) = seam.split_once('.') else {
        return json!({ "id": id, "harness": "a seam without a module" });
    };
    match catch_unwind(AssertUnwindSafe(|| {
        dispatch(module, name, &mut args, &warm)
    })) {
        Ok(None) => json!({ "id": id, "unsupported": true }),
        Ok(Some(Ok(Answer { result, after }))) => match after {
            Some(after) => json!({ "id": id, "ok": result, "after": after }),
            None => json!({ "id": id, "ok": result }),
        },
        Ok(Some(Err(Fail::Thrown(message)))) => json!({ "id": id, "err": message }),
        #[cfg(feature = "any-adapter")]
        Ok(Some(Err(Fail::Harness(message)))) => json!({ "id": id, "harness": message }),
        Err(panic) => {
            let message = panic
                .downcast_ref::<String>()
                .map(String::as_str)
                .or_else(|| panic.downcast_ref::<&str>().copied())
                .unwrap_or("a panic without a message");
            json!({ "id": id, "harness": format!("panic: {message}") })
        }
    }
}

pub fn run(cases: &Path, blobs: &Path, out: &Path) -> Result<(), String> {
    let io = |e: std::io::Error| e.to_string();
    let input = BufReader::new(fs::File::open(cases).map_err(io)?);
    let mut output = BufWriter::new(fs::File::create(out).map_err(io)?);
    let mut resolver = Resolver::new(blobs);
    for line in input.lines() {
        let case: Case = serde_json::from_str(&line.map_err(io)?).map_err(|e| e.to_string())?;
        writeln!(output, "{}", answer(&mut resolver, case)).map_err(io)?;
    }
    output.flush().map_err(io)
}
