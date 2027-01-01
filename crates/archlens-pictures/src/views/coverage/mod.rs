pub(super) mod encode;
pub(super) mod facts;
pub(super) mod render;
pub(super) mod types;
pub(super) mod verify;

use crate::model::{CoverageSource, ViewBuildInput};
use crate::registry::Drawings;
use archlens_core::model::ReviewViewsData;
use archlens_core::workspace::folders::FolderResolver;

pub(super) use encode::encode_coverage_cards as encode_cards;
pub(super) use encode::encode_coverage_text as encode_text;
pub(super) use types::CoverageFacts as Facts;
pub(super) use verify::verify_coverage as verify;

pub(super) const DESCRIPTION: &str =
    "Folder production lines, untested file lines, cold branches, and recent churn";
pub(super) const EXAMPLE: &str = "  node dist/cli/pictures.js --report reviews/pr --view coverage --inputs archlens-inputs.json --out reviews/pr/pictures/coverage";
pub(super) const INTERACTIVE_TAB: Option<&str> = None;
pub(super) const DRAWINGS: Drawings<Facts> =
    drawings! { "board" => |facts| Ok(render::render_coverage_board(facts)) };

pub(super) fn available(_: &ReviewViewsData) -> bool {
    true
}

pub(super) fn build(input: &ViewBuildInput<'_>, folders: &FolderResolver) -> Result<Facts, String> {
    let coverage = input
        .coverage
        .or(input.report.coverage.as_ref().map(CoverageSource::Result));
    let options = types::CoverageOptions {
        allow_revision_mismatch: input.allow_revision_mismatch,
    };
    facts::build_coverage_facts(input.report, coverage, options, folders)
}

replay! {
    facts::build_coverage_facts(
        data: &ReviewViewsData,
        coverage_input: Option<CoverageSource<'_>>,
        options: CoverageOptions,
        folders: &FolderResolver,
    ) -> Result<CoverageFacts, String>;
    encode::encode_coverage_text(facts: &CoverageFacts) -> String;
    encode::encode_coverage_cards(facts: &CoverageFacts) -> CardBundle;
    render::render_coverage_board(facts: &CoverageFacts) -> RenderedPicture;
    verify::verify_coverage(
        facts: &CoverageFacts,
        text: &str,
        cards: &CardBundle,
        render: Option<&PictureRenderResult>,
        png_size: Option<PngSize>,
    ) -> Result<(), String>;
}
