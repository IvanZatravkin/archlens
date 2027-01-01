use archlens_change::anchors::resolve_location;

use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::{FlowSide, ResolvedAnchor};

use super::super::Checker;
use super::Target;

impl Checker<'_> {
    pub(super) fn resolve_range(
        &mut self,
        map: &RawMap,
        side: FlowSide,
        target: Target<'_>,
        what: &str,
    ) -> Option<ResolvedAnchor> {
        let (Some(file), Some((first, last))) = (target.file(), target.range) else {
            self.failed(what, "anchor needs symbol, or file + lines");
            return None;
        };
        let at = side.as_str();
        let facts = self.facts;
        let Some(source) = facts.lines(side, &file) else {
            self.failed(what, format!("{file} does not exist at {at}"));
            return None;
        };
        let line = |number: f64| number as u32;
        let located =
            resolve_location(facts.data, side, &file, Some(line(first)), Some(line(last)));
        if located.is_err() || last > source.len() as f64 {
            let authored = match map.get("lines").filter(|l| **l != Raw::Null) {
                Some(lines) => js_string(Some(lines)),
                None => format!("{}-{}", number(first), number(last)),
            };
            let message = format!(
                "{file}:{authored} is not a real range at {at} (file has {} lines)",
                source.len()
            );
            self.failed(what, message);
            return None;
        }
        let quote = map.get("quote");
        if let Some(quote) = quote {
            let text = source[line(first) as usize - 1..line(last) as usize].join("\n");
            let quote = js_string(Some(quote));
            if !text.contains(&quote) {
                let message = format!(
                    "quote \"{quote}\" is not in {file}:{}-{} at {at}",
                    number(first),
                    number(last)
                );
                self.failed(what, message);
                return None;
            }
        }
        Some(ResolvedAnchor {
            side,
            file,
            line: line(first),
            end_line: line(last),
            symbol: target.symbol.filter(|s| !s.is_empty()),
            quote: quote.filter(|q| q.truthy()).map(|q| js_string(Some(q))),
        })
    }
}

fn number(value: f64) -> String {
    archlens_core::js::number_to_string(value)
}
