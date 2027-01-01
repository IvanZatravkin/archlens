//! @feature checked-change-reports

use crate::elk::ElkLayout;
use crate::text_ledger::{Panels, Verifier, Writer};
use archlens_report_model::doc::ReportFileError;
use archlens_report_model::model::{BarPicture, Placement, ReportProofSummary, Sections};
use archlens_report_model::sections::Section;

mod bars;
mod crates;
mod frame;
mod illustration;
mod outcomes;
mod timings;

macro_rules! sections {
    ($($module:ident $variant:ident $field:ident $key:literal $place:ident $check:literal $wire:literal,)+) => {
        pub(crate) fn html(
            sections: &Sections,
            place: Placement,
            elk: &mut ElkLayout,
        ) -> Result<String, ReportFileError> {
            let mut output = String::new();
            $(if place == Placement::$place && let Some(value) = &sections.$field {
                output.push_str(&$module::html(value, elk)?);
            })+
            Ok(output)
        }

        pub(crate) fn text(sections: &Sections, place: Placement, writer: &mut Writer, panels: &Panels<'_>) {
            $(if place == Placement::$place && let Some(value) = &sections.$field {
                $module::text(value, writer, panels);
            })+
        }

        pub(crate) fn ledger(sections: &Sections, place: Placement, verifier: &mut Verifier<'_>, panels: &Panels<'_>) {
            $(if place == Placement::$place && let Some(value) = &sections.$field {
                $module::ledger(value, verifier, panels);
            })+
        }

        /// Whether any section shows pictures the author attached.
        pub(crate) fn has_pictures(sections: &Sections) -> bool {
            false $(|| sections.$field.as_ref().is_some_and($module::has_pictures))+
        }

        pub(crate) fn proofs(sections: &Sections, summary: &mut ReportProofSummary) {
            $(if let Some(value) = &sections.$field {
                $module::proofs(value, summary);
            })+
        }

    };
}

archlens_report_model::with_sections!(sections);

pub(crate) fn empty_proofs<T>(_: &T, _: &mut ReportProofSummary) {}

pub(crate) fn no_pictures<T>(_: &T) -> bool {
    false
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BarLedger {
    pub entries: Vec<String>,
    pub drops: Vec<String>,
}

pub fn render_bar_html(picture: &BarPicture) -> Result<String, ReportFileError> {
    bars::html(picture, &mut ElkLayout::embedded())
}

pub use bars::layout_bar_picture;

pub fn render_bar_text(picture: &BarPicture) -> String {
    let mut writer = Writer::default();
    bars::text(picture, &mut writer, &Panels::default());
    writer.out.join("\n")
}

pub fn render_bar_ledger(picture: &BarPicture) -> BarLedger {
    let panels = Panels::default();
    let mut writer = Writer::default();
    bars::text(picture, &mut writer, &panels);
    let mut verifier = Verifier {
        ledger: &writer.ledger,
        single: false,
        drops: Vec::new(),
    };
    bars::ledger(picture, &mut verifier, &panels);
    BarLedger {
        entries: writer
            .ledger
            .entries
            .get(Section::Bars.key())
            .cloned()
            .unwrap_or_default(),
        drops: verifier.drops,
    }
}
