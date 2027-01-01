pub(super) mod encode;
pub(super) mod facts;
pub(super) mod render;
pub(super) mod types;
pub(super) mod verify;

use crate::model::ViewBuildInput;
use crate::registry::Drawings;
use archlens_core::model::ReviewViewsData;
use archlens_core::workspace::folders::FolderResolver;

pub(super) use encode::encode_link_changes_cards as encode_cards;
pub(super) use encode::encode_link_changes_text as encode_text;
pub(super) use types::LinkChangesFacts as Facts;
pub(super) use verify::verify_link_changes as verify;

pub(super) const DESCRIPTION: &str =
    "Cross-folder link changes (runtime vs type-only, upward and new cycles)";
pub(super) const EXAMPLE: &str = "  node dist/cli/pictures.js --report reviews/pr --view link-changes --out reviews/pr/pictures/link-changes";
pub(super) const INTERACTIVE_TAB: Option<&str> = None;
pub(super) const DRAWINGS: Drawings<Facts> =
    drawings! { "butterfly" => |facts| Ok(render::render_link_changes_butterfly(facts)) };

pub(super) fn available(_: &ReviewViewsData) -> bool {
    true
}

pub(super) fn build(input: &ViewBuildInput<'_>, folders: &FolderResolver) -> Result<Facts, String> {
    let options = types::LinkChangesOptions {
        all_folders: input.all_folders,
    };
    Ok(facts::build_link_changes_facts(
        input.report,
        options,
        folders,
    ))
}

replay! {
    facts::build_link_changes_facts(
        data: &ReviewViewsData,
        options: LinkChangesOptions,
        folders: &FolderResolver,
    ) -> LinkChangesFacts;
    encode::encode_link_changes_text(facts: &LinkChangesFacts) -> String;
    encode::encode_link_changes_cards(facts: &LinkChangesFacts) -> CardBundle;
    render::render_link_changes_butterfly(facts: &LinkChangesFacts) -> RenderedPicture;
    verify::verify_link_changes(
        facts: &LinkChangesFacts,
        text: &str,
        cards: &CardBundle,
        render: Option<&PictureRenderResult>,
        png_size: Option<PngSize>,
    ) -> Result<(), String>;
}
