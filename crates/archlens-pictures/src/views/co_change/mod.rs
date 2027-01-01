pub(super) mod encode;
pub(super) mod facts;
pub(super) mod render;
pub(super) mod types;
pub(super) mod verify;

use crate::model::ViewBuildInput;
use crate::registry::Drawings;
use archlens_core::model::ReviewViewsData;
use archlens_core::workspace::folders::FolderResolver;

pub(super) use encode::encode_co_change_cards as encode_cards;
pub(super) use encode::encode_co_change_text as encode_text;
pub(super) use types::CoChangeFacts as Facts;
pub(super) use verify::verify_co_change as verify;

pub(super) const DESCRIPTION: &str =
    "Folders that change together (Jaccard UPGMA+OLO matrix with cluster and unlinked frames)";
pub(super) const EXAMPLE: &str = "  node dist/cli/pictures.js --report reviews/pr --view co-change --out reviews/pr/pictures/co-change";
pub(super) const INTERACTIVE_TAB: Option<&str> = None;
pub(super) const DRAWINGS: Drawings<Facts> =
    drawings! { "matrix" => render::render_co_change_matrix };

pub(super) fn available(data: &ReviewViewsData) -> bool {
    data.history.as_ref().is_some_and(|h| !h.events.is_empty())
}

pub(super) fn build(input: &ViewBuildInput<'_>, folders: &FolderResolver) -> Result<Facts, String> {
    facts::build_co_change_facts(input.report, folders)
}

replay! {
    facts::optimal_leaf_order_cluster(
        items: &[String],
        dist: &[Vec<f64>],
        cutoff: f64,
    ) -> LeafOrder;
    facts::build_co_change_facts(
        data: &ReviewViewsData,
        folders: &FolderResolver,
    ) -> Result<CoChangeFacts, String>;
    encode::encode_co_change_text(facts: &CoChangeFacts) -> String;
    encode::encode_co_change_cards(facts: &CoChangeFacts) -> CardBundle;
    render::render_co_change_matrix(facts: &CoChangeFacts) -> Result<RenderedPicture, String>;
    verify::verify_co_change(
        facts: &CoChangeFacts,
        text: &str,
        cards: &CardBundle,
        render: Option<&PictureRenderResult>,
        png_size: Option<PngSize>,
    ) -> Result<(), String>;
}
