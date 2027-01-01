pub(super) mod encode;
pub(super) mod types;
pub(super) mod verify;

use crate::encode::{RUNTIME_TOP_FOLDERS, RUNTIME_TOP_ROUTES};
use crate::model::{CardBundle, PictureRenderResult};
use crate::model::{RuntimeSource, ViewBuildInput};
use crate::registry::Drawings;
use crate::verify::PngSize;
use archlens_core::model::ReviewViewsData;
use archlens_core::workspace::folders::FolderResolver;

pub(super) use encode::encode_runtime_routes_cards as encode_cards;
pub(super) use types::RuntimeFacts as Facts;

pub(super) const DESCRIPTION: &str = "Hot caller-to-callee folder routes, folder self time, and no-import flags from runtime profile";
pub(super) const EXAMPLE: &str = "  node dist/cli/pictures.js --report reviews/pr --view runtime-routes --inputs runtime.json --out reviews/pr/pictures/runtime-routes";
pub(super) const INTERACTIVE_TAB: Option<&str> = Some("radial");
pub(super) const DRAWINGS: Drawings<Facts> = Drawings::TextOnly;

pub(super) fn available(data: &ReviewViewsData) -> bool {
    data.runtime.is_some()
}

pub(super) fn build(input: &ViewBuildInput<'_>, _: &FolderResolver) -> Result<Facts, String> {
    match input.runtime {
        None => Err("No runtime facts in the report and no --inputs manifest with runtime data for view runtime-routes.".to_string()),
        Some(RuntimeSource::Facts(facts)) => Ok(facts),
        Some(RuntimeSource::Result(result)) => result.facts.as_ref().ok_or_else(|| {
            let status = result.status_lines.join(" ");
            if status.is_empty() {
                "Runtime connector returned no facts.".to_string()
            } else {
                status
            }
        }),
    }.cloned()
}

pub(super) fn encode_text(facts: &Facts) -> String {
    encode::encode_runtime_routes_text(facts, RUNTIME_TOP_ROUTES, RUNTIME_TOP_FOLDERS)
}

pub(super) fn verify(
    facts: &Facts,
    text: &str,
    cards: &CardBundle,
    render: Option<&PictureRenderResult>,
    _: Option<PngSize>,
) -> Result<(), String> {
    verify::verify_runtime_routes(
        facts,
        text,
        cards,
        render,
        RUNTIME_TOP_ROUTES,
        RUNTIME_TOP_FOLDERS,
    )
}

replay! {
    encode::encode_runtime_routes_text(
        facts: &RuntimeFacts,
        top_routes: usize,
        top_folders: usize,
    ) -> String;
    encode::encode_runtime_routes_cards(facts: &RuntimeFacts) -> CardBundle;
    verify::verify_runtime_routes(
        facts: &RuntimeFacts,
        text: &str,
        cards: &CardBundle,
        render: Option<&PictureRenderResult>,
        top_routes: usize,
        top_folders: usize,
    ) -> Result<(), String>;
}
