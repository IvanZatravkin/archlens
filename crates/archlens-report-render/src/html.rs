//! Port of `src/report/html.ts`.

use crate::elk::ElkLayout;
use crate::highlight::HighlightError;
use archlens_report_model::doc::ReportFileError;
use archlens_report_model::model::{FlowSide, ReportModel};
use archlens_report_model::sections::Placement;

#[cfg(test)]
use crate::highlight::Highlighter;
#[cfg(test)]
use archlens_drawing::escape_xml as esc;
#[cfg(test)]
use archlens_report_model::doc::Raw;
#[cfg(test)]
use archlens_report_model::model::*;

mod code;
mod contracts;
mod document;
mod panels;
mod pictures;

#[cfg(test)]
mod svg_bounds;
#[cfg(test)]
mod tests;

impl From<HighlightError> for ReportFileError {
    fn from(error: HighlightError) -> Self {
        Self(format!(
            "highlighting failed in /{}/: {}",
            error.pattern, error.message
        ))
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReportPages {
    pub page: String,
    pub diffs: String,
}

/// Static report page plus a full-diff page for changed files only. Reads only the model.
///
/// Errors where TypeScript throws: a `null` term, or a highlighter failure.
pub fn render_report_pages(model: &ReportModel) -> Result<ReportPages, ReportFileError> {
    let mut code = code::CodeCache::new(
        &model.sources,
        &model.changed_files,
        &model.base_revision,
        &model.head_revision,
    );
    let single = model.revision.is_some();
    let notes = panels::ElementNotes::new(&model.pictures, single);
    let mut elk = ElkLayout::embedded();
    let pictures = pictures::render_pictures(
        &model.lanes,
        &model.types,
        &model.pictures,
        single,
        &mut elk,
    )?;
    let before = crate::sections::html(&model.sections, Placement::BeforePictures, &mut elk)?;
    let after = crate::sections::html(&model.sections, Placement::AfterPictures, &mut elk)?;
    let terms = document::render_terms(&model.terms)?;
    let panels: String = model
        .panels
        .iter()
        .map(|panel| panels::render_panel(panel, &notes, &mut code))
        .collect::<Result<_, _>>()?;
    let page = document::render_main_page(model, &terms, &before, &pictures, &after, &panels);

    let mut files = String::new();
    for changed in &model.changed_files {
        files.push_str(&code.file_diff(changed)?);
    }
    let diffs = document::render_diffs_page(
        &model.title,
        &code.short_revision(FlowSide::Base),
        &code.short_revision(FlowSide::Head),
        &files,
    );
    Ok(ReportPages { page, diffs })
}
