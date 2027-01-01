use indexmap::IndexSet;

use super::super::{CheckedPictureInfo, Checker};
use super::Picture;
use crate::call_check::{ChangedScope, collect_omitted_call_links, listed_box_ids};
use archlens_report_model::doc::{Raw, RawMap};

impl<'a> Checker<'a> {
    pub(super) fn check_omitted(
        &mut self,
        picture: &RawMap,
        shared: &Picture<'_, 'a>,
        drawn: &IndexSet<String>,
        info: &mut CheckedPictureInfo,
    ) {
        let Some((index, scopes)) = &shared.index else {
            let boxes = picture.get("boxes").and_then(Raw::as_list);
            if boxes.is_some_and(|b| b.items.len() >= 2) {
                info.omitted_notes.push(format!(
                    "omitted links not checked: no code analysis engine available at {}",
                    shared.side.as_str()
                ));
            }
            return;
        };
        info.omitted_links = collect_omitted_call_links(
            picture,
            drawn,
            index,
            scopes,
            Some(ChangedScope::Facts(self.facts)),
        );
        for link in &info.omitted_links {
            let samples: Vec<String> = link
                .samples
                .iter()
                .map(|s| format!("{}:{}", s.file, s.line))
                .collect();
            let plural = if link.sites == 1 { "" } else { "s" };
            let changed = if link.changed {
                format!(", {} changed", link.changed_sites)
            } else {
                String::new()
            };
            let message = format!(
                "omitted call link {} -> {} ({} site{plural}{changed}; {})",
                link.from,
                link.to,
                link.sites,
                samples.join(", ")
            );
            self.warned(&format!("picture {}", shared.id), message);
        }
        let not_collected = index
            .limits_by_provider
            .get("typescript")
            .and_then(|limits| {
                limits.iter().find(|l| {
                    l.kind == "not-collected"
                        && l.location.as_ref().is_none_or(|at| at.file.is_empty())
                })
            });
        if let Some(limit) = not_collected {
            info.omitted_notes
                .push(format!("omitted TS links not checked: {}", limit.detail));
        }
        let claims = |extension: &str| {
            scopes
                .boxes
                .values()
                .flat_map(|s| &s.files)
                .any(|file| file.ends_with(extension))
        };
        if claims(".py") {
            info.omitted_notes
                .push("Rust/Python call links are not indexed for omitted links".into());
        } else if claims(".rs") {
            info.omitted_notes
                .push("Rust call targets are not statically resolved for omitted links".into());
        }
        if claims(".wgsl") {
            info.omitted_notes
                .push("WGSL call links are not statically indexed for omitted links".into());
        }
        if !scopes.overlapping_boxes.is_empty() {
            info.omitted_notes.push(format!(
                "overlapping box claims excluded from omitted links: {}",
                listed_box_ids(scopes.overlapping_boxes.iter(), &scopes.unnamed_boxes)
            ));
        }
    }
}
