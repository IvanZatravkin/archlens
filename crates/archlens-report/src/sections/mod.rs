//! @feature checked-change-reports

use crate::anchor_visit::Anchors;
use crate::checker::Checker;
use crate::section::{ArrowEvidence, Resolution};
use archlens_report_model::doc::{Raw, RawMap, ReportDocument, ReportFileError};
use archlens_report_model::records::FlowSide;
use archlens_report_model::sections::{Section, Sections};
use serde_json::Value;

mod bars;
mod crates;
mod frame;
mod illustration;
mod outcomes;
mod timings;

macro_rules! sections {
    ($($module:ident $variant:ident $field:ident $key:literal $place:ident $check:literal $wire:literal,)+) => {
        #[derive(Default)]
        pub(crate) struct CheckedSections {
            $(pub(crate) $field: $module::Checked,)+
        }

        pub(crate) fn check(
            section: Section,
            sections: &mut CheckedSections,
            checker: &mut Checker<'_>,
        ) -> Result<(), ReportFileError> {
            match section {
                $(Section::$variant => {
                    if let Some(spec) = checker.doc.root.get($key) {
                        if let (Some(kind), Some(map)) = ($module::KEYS, spec.as_map()) {
                            checker.keys_map(kind, map, $key);
                            checker.captions_of_map(kind, map, Some("head"), $key);
                        }
                        sections.$field = $module::check(checker, spec)?;
                    }
                })+
            }
            Ok(())
        }

        impl CheckedSections {
            pub(crate) fn arrow_evidence<'a>(
                &'a self,
                root: &'a RawMap,
                side: FlowSide,
            ) -> Option<ArrowEvidence<'a>> {
                for section in Section::CHECK {
                    match section {
                        $(Section::$variant => {
                            if let Some(spec) = root.get($key).and_then(Raw::as_map)
                                && let Some(evidence) = $module::arrow_evidence(spec, &self.$field, side)
                            {
                                return Some(evidence);
                            }
                        })+
                    }
                }
                None
            }

            pub(crate) fn resolve(
                &self,
                root: &RawMap,
                mut ctx: Resolution<'_, '_>,
            ) -> Result<Sections, ReportFileError> {
                let mut sections = Sections::default();
                for section in Section::WIRE {
                    match section {
                        $(Section::$variant => {
                            let spec = crate::resolution::truthy(root, $key);
                            sections.$field = $module::resolve(spec, &self.$field, &mut ctx)?;
                        })+
                    }
                }
                Ok(sections)
            }
        }

        pub(crate) fn render_refusal(root: &RawMap) -> Option<String> {
            for section in Section::PAGE {
                match section {
                    $(Section::$variant => {
                        if let Some(map) = root.get($key).and_then(Raw::as_map)
                            && let Some(reason) = crate::text_fields::refusal(map, Some($key), $module::FIELDS)
                        {
                            return Some(reason);
                        }
                    })+
                }
            }
            None
        }

        pub(crate) fn anchors<'a>(root: &'a RawMap, anchors: &mut Anchors<'_, 'a>) {
            for section in Section::PAGE {
                match section {
                    $(Section::$variant => {
                        if let Some(map) = root.get($key).and_then(Raw::as_map) {
                            $module::anchors(map, anchors);
                        }
                    })+
                }
            }
        }

        /// Queries authored directly on sections. Anchor queries follow their own side.
        pub fn authored_queries(doc: &ReportDocument) -> Vec<Value> {
            let mut queries = Vec::new();
            for section in Section::PAGE {
                match section {
                    $(Section::$variant => {
                        if let Some(query) = doc.root.get($key).and_then($module::query) {
                            queries.push(query);
                        }
                    })+
                }
            }
            queries
        }

        /// Whether a section requests a drawing on this side, after the host checks pictures.
        pub fn needs_side(doc: &ReportDocument, side: FlowSide) -> Result<bool, String> {
            for section in Section::PAGE {
                match section {
                    $(Section::$variant => {
                        if let Some(spec) = doc.root.get($key) && $module::needs_side(spec, side)? {
                            return Ok(true);
                        }
                    })+
                }
            }
            Ok(false)
        }
    };
}

archlens_report_model::with_sections!(sections);
