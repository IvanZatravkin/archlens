pub(super) mod encode;
pub(super) mod types;
pub(super) mod verify;

use crate::encode::{RUNTIME_TOP_FOLDERS, RUNTIME_TOP_ROUTES};
use crate::model::ViewBuildInput;
use crate::model::{CardBundle, PictureRenderResult};
use crate::registry::Drawings;
use crate::verify::PngSize;
use archlens_core::model::ReviewViewsData;
use archlens_core::workspace::folders::FolderResolver;

pub(super) use encode::encode_runtime_delta_cards as encode_cards;
pub(super) use types::RuntimeDeltaFacts as Facts;

pub(super) const DESCRIPTION: &str =
    "Base-to-head runtime share delta with measured noise threshold, or single-profile snapshot";
pub(super) const EXAMPLE: &str = "  node dist/cli/pictures.js --report reviews/pr --view runtime-delta --inputs head.json --inputs-base base.json --out reviews/pr/pictures/runtime-delta";
pub(super) const INTERACTIVE_TAB: Option<&str> = None;
pub(super) const DRAWINGS: Drawings<Facts> = Drawings::TextOnly;

pub(super) fn available(data: &ReviewViewsData) -> bool {
    data.runtime_delta.is_some()
}

pub(super) fn build(input: &ViewBuildInput<'_>, _: &FolderResolver) -> Result<Facts, String> {
    input
        .runtime_delta
        .or(input.report.runtime_delta.as_ref())
        .cloned().ok_or_else(|| {
            "No --inputs manifest with runtime data (or embedded runtimeDelta) provided for view runtime-delta."
                .to_string()
        })
}

pub(super) fn encode_text(facts: &Facts) -> String {
    encode::encode_runtime_delta_text(facts, RUNTIME_TOP_ROUTES, RUNTIME_TOP_FOLDERS)
}

pub(super) fn verify(
    facts: &Facts,
    text: &str,
    cards: &CardBundle,
    render: Option<&PictureRenderResult>,
    _: Option<PngSize>,
) -> Result<(), String> {
    verify::verify_runtime_delta(
        facts,
        text,
        cards,
        render,
        RUNTIME_TOP_ROUTES,
        RUNTIME_TOP_FOLDERS,
    )
}

replay! {
    encode::select_runtime_delta_rows(
        facts: &RuntimeDeltaFacts,
        top_routes: usize,
        top_folders: usize,
    ) -> SelectedDeltaRows<'_>;
    encode::encode_runtime_delta_text(
        facts: &RuntimeDeltaFacts,
        top_routes: usize,
        top_folders: usize,
    ) -> String;
    encode::encode_runtime_delta_cards(facts: &RuntimeDeltaFacts) -> CardBundle;
    verify::verify_runtime_delta(
        facts: &RuntimeDeltaFacts,
        text: &str,
        cards: &CardBundle,
        render: Option<&PictureRenderResult>,
        top_routes: usize,
        top_folders: usize,
    ) -> Result<(), String>;
}
