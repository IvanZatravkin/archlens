pub(super) mod encode;
pub(super) mod facts;
pub(super) mod render;
pub(super) mod types;
pub(super) mod verify;

use crate::model::ViewBuildInput;
use crate::registry::Drawings;
use archlens_core::model::ReviewViewsData;
use archlens_core::workspace::folders::FolderResolver;

pub(super) use encode::encode_quiet_changes_cards as encode_cards;
pub(super) use encode::encode_quiet_changes_text as encode_text;
pub(super) use types::QuietChangesFacts as Facts;
pub(super) use verify::verify_quiet_changes as verify;

pub(super) const DESCRIPTION: &str =
    "Quiet behaviour and public-contract changes per folder and unit";
pub(super) const EXAMPLE: &str = "  node dist/cli/pictures.js --report reviews/pr --view quiet-changes --technique treemap --out reviews/pr/pictures/quiet-changes";
pub(super) const INTERACTIVE_TAB: Option<&str> = None;
pub(super) const DRAWINGS: Drawings<Facts> = drawings! {
    "board" => |facts| Ok(render::render_quiet_changes_board(facts)),
    "treemap" => render::render_quiet_changes_treemap,
};

pub(super) fn available(data: &ReviewViewsData) -> bool {
    data.decisions.is_some()
}

pub(super) fn build(input: &ViewBuildInput<'_>, folders: &FolderResolver) -> Result<Facts, String> {
    facts::build_quiet_changes_facts(input.report, folders)
}

replay! {
    facts::build_quiet_changes_facts(
        data: &ReviewViewsData,
        folders: &FolderResolver,
    ) -> Result<QuietChangesFacts, String>;
    encode::unit_sites(u: &QuietUnitFact) -> String;
    encode::encode_quiet_changes_text(facts: &QuietChangesFacts) -> String;
    encode::encode_quiet_changes_cards(facts: &QuietChangesFacts) -> CardBundle;
    render::render_quiet_changes_board(facts: &QuietChangesFacts) -> RenderedPicture;
    render::squarify(
        items: &[(&str, f64)],
        x: f64,
        y: f64,
        w: f64,
        h: f64,
    ) -> indexmap::IndexMap<String, [f64; 4]>;
    render::render_quiet_changes_treemap(
        facts: &QuietChangesFacts,
    ) -> Result<RenderedPicture, String>;
    verify::verify_quiet_changes(
        facts: &QuietChangesFacts,
        text: &str,
        cards: &CardBundle,
        render: Option<&PictureRenderResult>,
        png_size: Option<PngSize>,
    ) -> Result<(), String>;
}
