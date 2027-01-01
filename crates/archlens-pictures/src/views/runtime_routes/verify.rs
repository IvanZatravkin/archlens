use crate::facts::cmp_ci;
use crate::model::{CardBundle, PictureRenderResult};
use crate::verify::{
    card_lines, dash_or, expect, failed, group, group_num, pattern, runtime_rows, verify_card_set,
};
use archlens_core::js::to_number;
use indexmap::IndexSet;
use regex::Regex;
use std::collections::HashMap;
use std::sync::LazyLock;

use super::types::RuntimeFacts;

/// `text` holds a number equal to `want`; absent and `null` counts print as `-`.
fn same_count(text: &str, want: Option<f64>) -> bool {
    text == dash_or(want)
}

// @topic picture-verification
/// TypeScript's defaults are `RUNTIME_TOP_ROUTES` and `RUNTIME_TOP_FOLDERS`.
pub fn verify_runtime_routes(
    facts: &RuntimeFacts,
    text: &str,
    cards: &CardBundle,
    render: Option<&PictureRenderResult>,
    top_routes: usize,
    top_folders: usize,
) -> Result<(), String> {
    static HEADER: LazyLock<Regex> = LazyLock::new(|| {
        pattern(
            r"^folder=({w}) self_ms=({d}(?:\.{d})?) self_share=({d}\.{d})% stack_ms=({d}(?:\.{d})?) stack_share=({d}\.{d})% calls=(-|{d}) routes_out=({d}) routes_in=({d}) no_import_routes=({d})$",
        )
    });

    expect!(
        render.is_none(),
        "runtime-routes is text and cards only and must not produce a picture render"
    );
    let rows = runtime_rows(text);
    expect!(
        rows.headers.len() >= 4,
        "Runtime-routes text missing header/caveats"
    );
    expect!(
        ["Caveat (window)", "Caveat (libraries)", "Caveat (overhead)"]
            .iter()
            .all(|caveat| rows.headers.iter().any(|l| l.contains(caveat))),
        "Runtime-routes text must include window, libraries, and overhead caveats"
    );
    expect!(
        rows.total == rows.headers.len() + rows.routes.len() + rows.folders.len(),
        "Runtime-routes unexpected row kind"
    );

    let want_routes = &facts.routes[..top_routes.min(facts.routes.len())];
    expect!(
        rows.routes.len() == want_routes.len(),
        "Runtime-routes route row count != facts"
    );
    for (want, line) in want_routes.iter().zip(&rows.routes) {
        let cols: Vec<&str> = line.split('\t').collect();
        expect!(
            cols.len() == 8,
            "Runtime-routes route row column count: {line}"
        );
        expect!(
            cols[1] == want.caller_folder
                && cols[2] == want.callee_folder
                && to_number(cols[3]) == want.union_ms
                && same_count(cols[5], want.calls)
                && cols[6] == if want.no_import { "1" } else { "0" }
                && to_number(cols[7]) == want.file_pairs.unwrap_or(0) as f64,
            "Runtime-routes route row mismatch at {} -> {}",
            want.caller_folder,
            want.callee_folder
        );
    }

    let want_folders: Vec<_> = facts
        .folders
        .iter()
        .filter(|f| f.self_ms > 0.0 || f.stack_ms.unwrap_or(0.0) > 0.0)
        .take(top_folders)
        .collect();
    expect!(
        rows.folders.len() == want_folders.len(),
        "Runtime-routes folder row count != facts"
    );
    for (want, line) in want_folders.iter().zip(&rows.folders) {
        let cols: Vec<&str> = line.split('\t').collect();
        expect!(
            cols.len() == 7,
            "Runtime-routes folder row column count: {line}"
        );
        expect!(
            cols[1] == want.folder
                && to_number(cols[2]) == want.self_ms
                && to_number(cols[4]) == want.stack_ms.unwrap_or(0.0)
                && same_count(cols[6], want.calls.flatten()),
            "Runtime-routes folder row mismatch at {}",
            want.folder
        );
    }

    let mut folder_set: IndexSet<&str> = facts.folders.iter().map(|f| f.folder.as_str()).collect();
    for r in &facts.routes {
        folder_set.extend([r.caller_folder.as_str(), r.callee_folder.as_str()]);
    }
    for pair in facts.file_pairs.iter().flatten() {
        folder_set.extend([pair.caller_folder.as_str(), pair.callee_folder.as_str()]);
    }
    let mut card_folders: Vec<&str> = folder_set.into_iter().collect();
    card_folders.sort_by(|a, b| cmp_ci(a, b));
    verify_card_set(cards, &card_folders, "Runtime-routes")?;

    let by_name: HashMap<&str, _> = facts
        .folders
        .iter()
        .map(|f| (f.folder.as_str(), f))
        .collect();
    let mut route_rows_total = 0;
    for label in card_folders {
        let card = card_lines(cards, label);
        let header = HEADER.captures(card[0]).filter(|c| group(c, 1) == label);
        let Some(header) = header else {
            return Err(failed(format!(
                "Runtime-routes card header {label}: {}",
                card[0]
            )));
        };
        let folder = by_name.get(label);
        expect!(
            group_num(&header, 2) == folder.map_or(0.0, |f| f.self_ms)
                && group_num(&header, 4) == folder.and_then(|f| f.stack_ms).unwrap_or(0.0)
                && same_count(group(&header, 6), folder.and_then(|f| f.calls.flatten())),
            "Runtime-routes card folder != facts {label}"
        );
        let route_rows = card[1..]
            .iter()
            .filter(|l| l.starts_with("route\t"))
            .count();
        expect!(
            group_num(&header, 7) + group_num(&header, 8) == route_rows as f64,
            "Runtime-routes card route count {label}"
        );
        route_rows_total += route_rows;
    }
    expect!(
        route_rows_total == facts.routes.len() * 2,
        "Runtime-routes total card route rows != 2 * routes"
    );
    Ok(())
}
