use super::encode::select_runtime_delta_rows;
use crate::facts::cmp_ci;
use crate::model::{CardBundle, PictureRenderResult};
use crate::verify::{expect, runtime_rows, verify_card_set};
use archlens_core::js::to_lower_case;
use indexmap::IndexSet;

use super::types::RuntimeDeltaFacts;

// @topic picture-verification
/// TypeScript's defaults are `RUNTIME_TOP_ROUTES` and `RUNTIME_TOP_FOLDERS`.
pub fn verify_runtime_delta(
    facts: &RuntimeDeltaFacts,
    text: &str,
    cards: &CardBundle,
    render: Option<&PictureRenderResult>,
    top_routes: usize,
    top_folders: usize,
) -> Result<(), String> {
    expect!(
        render.is_none(),
        "runtime-delta is text and cards only and must not produce a picture render"
    );
    let rows = runtime_rows(text);
    expect!(
        rows.headers.len() >= 4,
        "Runtime-delta text missing header/caveats"
    );
    let header_says = |part: &str| rows.headers.iter().any(|l| l.contains(part));
    let header_says_in_any_case =
        |part: &str| rows.headers.iter().any(|l| to_lower_case(l).contains(part));
    expect!(
        header_says("Threshold:") && header_says(&facts.threshold.source),
        "Runtime-delta text must print threshold and its source"
    );
    if facts.mode == "snapshot" {
        expect!(
            header_says("no base profile: no change claim"),
            "Runtime-delta snapshot must state no base profile: no change claim"
        );
    }
    if facts.ancestry == "not-ancestor" {
        expect!(
            header_says_in_any_case("not an ancestor"),
            "Runtime-delta must report when base is not an ancestor of head"
        );
    }
    if facts.scenario == "mismatch" {
        expect!(
            header_says_in_any_case("scenario differs"),
            "Runtime-delta must report when scenario differs"
        );
    }
    expect!(
        rows.total == rows.headers.len() + rows.routes.len() + rows.folders.len(),
        "Runtime-delta unexpected row kind"
    );

    let want = select_runtime_delta_rows(facts, top_routes, top_folders);
    expect!(
        rows.routes.len() == want.routes.len(),
        "Runtime-delta route row count != facts"
    );
    for (w, line) in want.routes.iter().zip(&rows.routes) {
        let cols: Vec<&str> = line.split('\t').collect();
        expect!(
            cols.len() == 13,
            "Runtime-delta route row column count: {line}"
        );
        expect!(
            cols[1] == w.caller_folder
                && cols[2] == w.callee_folder
                && cols[3] == w.presence
                && cols[4] == w.verdict
                && cols[12] == if w.no_import { "1" } else { "0" },
            "Runtime-delta route row mismatch at {} -> {}",
            w.caller_folder,
            w.callee_folder
        );
    }

    expect!(
        rows.folders.len() == want.folders.len(),
        "Runtime-delta folder row count != facts"
    );
    for (w, line) in want.folders.iter().zip(&rows.folders) {
        let cols: Vec<&str> = line.split('\t').collect();
        expect!(
            cols.len() == 11,
            "Runtime-delta folder row column count: {line}"
        );
        expect!(
            cols[1] == w.folder && cols[2] == w.presence && cols[3] == w.verdict,
            "Runtime-delta folder row mismatch at {}",
            w.folder
        );
    }

    let mut folder_set: IndexSet<&str> = facts.folders.iter().map(|f| f.folder.as_str()).collect();
    for r in &facts.routes {
        folder_set.extend([r.caller_folder.as_str(), r.callee_folder.as_str()]);
    }
    let mut card_folders: Vec<&str> = folder_set.into_iter().collect();
    card_folders.sort_by(|a, b| cmp_ci(a, b));
    verify_card_set(cards, &card_folders, "Runtime-delta")
}
