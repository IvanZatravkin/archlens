//! The anchors of a type, box or port: the caller's resolver, or the check's own when the caller
//! gives none (`fallbackResolveAnchor`).

use archlens_change::anchors::{resolve_location, resolve_symbol_node, side_node};
use archlens_core::js;

use super::{Checker, prop, truthy};
use crate::anchor_select::{SelectSpec, select_lines};
use crate::engine_access::resolve_query_anchor;
use crate::resolution::collect_spec_anchors;
use archlens_report_model::doc::{Raw, RawMap, ReportFileError};
use archlens_report_model::js_raw::{js_length, js_string};
use archlens_report_model::records::{FlowSide, ResolvedAnchor};

impl Checker<'_, '_, '_> {
    pub(super) fn resolve_spec_anchors(
        &mut self,
        spec: &RawMap,
        what: &str,
    ) -> Result<Vec<ResolvedAnchor>, ReportFileError> {
        if let Some(cached) = self.options.anchors.get(&spec.id) {
            let cached = cached.clone();
            self.anchors.insert(spec.id, cached.clone());
            return Ok(cached);
        }
        let mut resolved = Vec::new();
        for (index, anchor) in collect_spec_anchors(spec)?.iter().enumerate() {
            let label = format!("{what} anchor {}", index + 1);
            let found = match self.options.host.as_deref_mut() {
                Some(host) => host.resolve_anchor(Some(anchor), &label),
                None => self.fallback_resolve_anchor(anchor, &label)?,
            };
            resolved.extend(found);
        }
        self.anchors.insert(spec.id, resolved.clone());
        Ok(resolved)
    }

    fn fallback_resolve_anchor(
        &mut self,
        anchor: &Raw,
        what: &str,
    ) -> Result<Option<ResolvedAnchor>, ReportFileError> {
        if !matches!(anchor, Raw::Map(_) | Raw::List(_)) {
            self.fail(what, "anchor missing");
            return Ok(None);
        }
        match self.locate(anchor)? {
            Ok(found) => Ok(Some(found)),
            Err(message) => {
                self.fail(what, &message);
                Ok(None)
            }
        }
    }

    /// The inner error is the finding; the outer one is where TypeScript throws.
    fn locate(&self, anchor: &Raw) -> Result<Result<ResolvedAnchor, String>, ReportFileError> {
        let get = |key: &str| prop(anchor, key);
        let single = self.doc.root.get("revision").is_some();
        let at = match get("at") {
            None | Some(Raw::Null) => single.then(|| Raw::Str("head".into())),
            at => at.cloned(),
        };
        let side = match at.as_ref().and_then(Raw::as_str) {
            Some("base") => FlowSide::Base,
            Some("head") => FlowSide::Head,
            _ => {
                return Ok(Err(format!(
                    "anchor.at must be base or head (got {})",
                    js_string(at.as_ref())
                )));
            }
        };
        let side_name = side.as_str();

        let lines = get("lines").map(|lines| js_string(Some(lines)));
        let mut range = None;
        if let Some(lines) = &lines {
            let Some(found) = line_range(lines) else {
                return Ok(Err(format!("lines \"{lines}\" is not N or N-M")));
            };
            range = Some(found);
        }
        let mut file = get("file").cloned();
        if let Some(query) = get("query") {
            if ["file", "lines", "symbol", "within", "match"]
                .iter()
                .any(|key| get(key).is_some())
            {
                return Ok(Err(
                    "query selects file and lines itself: do not combine it with file, lines, \
                     symbol, within, or match"
                        .to_string(),
                ));
            }
            let Some(engine) = self.options.engines.get(side) else {
                return Ok(Err(format!(
                    "no engine provider is available at {side_name} for query anchor"
                )));
            };
            match resolve_query_anchor(engine, query) {
                Err(message) => return Ok(Err(message)),
                Ok(found) => {
                    file = Some(Raw::Str(found.file));
                    range = Some((f64::from(found.line), f64::from(found.end_line)));
                }
            }
        }

        let (within, matching) = (get("within"), get("match"));
        if within.is_some() || matching.is_some() {
            if get("lines").is_some() || truthy(get("symbol")) {
                return Ok(Err(
                    "within and match select the lines themselves: give file with them, not lines \
                     or symbol"
                        .to_string(),
                ));
            }
            let Some(named) = get("file").filter(|file| file.truthy()) else {
                return Ok(Err("within and match need file".to_string()));
            };
            let named = js_string(Some(named));
            let Some(source) = self.facts.lines(side, &named) else {
                return Ok(Err(format!("{named} does not exist at {side_name}")));
            };
            let within = within.map(|within| js_string(Some(within)));
            let matching_length = match matching {
                None | Some(Raw::Str(_)) => None,
                value => Some(js_length(value)?.unwrap_or(f64::NAN)),
            };
            let matching = matching.map(|matching| js_string(Some(matching)));
            let spec = SelectSpec {
                within: within.as_deref(),
                matching: matching.as_deref(),
                matching_length,
            };
            match select_lines(&named, &source.join("\n"), spec) {
                Err(reason) => return Ok(Err(reason)),
                Ok(selected) => {
                    range = Some((f64::from(selected.start_line), f64::from(selected.end_line)));
                }
            }
        }

        self.finish_locate(anchor, side, side_name, file, range, lines)
    }

    fn finish_locate(
        &self,
        anchor: &Raw,
        side: FlowSide,
        side_name: &str,
        mut file: Option<Raw>,
        mut range: Option<(f64, f64)>,
        lines: Option<String>,
    ) -> Result<Result<ResolvedAnchor, String>, ReportFileError> {
        let get = |key: &str| prop(anchor, key);
        let mut symbol = None;
        if let Some(wanted) = get("symbol").filter(|symbol| symbol.truthy()) {
            let wanted = js_string(Some(wanted));
            let filter = file
                .as_ref()
                .filter(|file| file.truthy())
                .map(|file| js_string(Some(file)));
            let node = match resolve_symbol_node(
                &self.facts.data.review.nodes,
                side,
                &wanted,
                filter.as_deref(),
            ) {
                Ok(node) => node,
                Err((_, reason)) => {
                    return Ok(Err(format!(
                        "symbol {wanted} does not exist at {side_name}: {reason}"
                    )));
                }
            };
            let Some(found) = side_node(node, side) else {
                return Ok(Err(format!(
                    "symbol {wanted} does not exist at {side_name}"
                )));
            };
            if let Some(named) = file.as_ref().filter(|file| file.truthy())
                && named.as_str() != Some(found.file.as_str())
            {
                return Ok(Err(format!(
                    "symbol is in {}, not {}",
                    found.file,
                    js_string(Some(named))
                )));
            }
            file = Some(Raw::Str(found.file.clone()));
            symbol = Some(node.node.id.clone());
            let (start, end) = (
                f64::from(found.location.line),
                f64::from(found.location.end_line),
            );
            if let Some((from, to)) = range
                && (from < start || to > end)
            {
                return Ok(Err(format!(
                    "lines {} are outside {wanted} ({start}-{end}) at {side_name}",
                    lines.as_deref().unwrap_or("undefined")
                )));
            }
            range = range.or(Some((start, end)));
        }

        let (Some(file), Some((from, to))) = (file.filter(Raw::truthy), range) else {
            return Ok(Err("anchor needs symbol, or file + lines".to_string()));
        };
        let file = js_string(Some(&file));
        let Some(source) = self.facts.lines(side, &file) else {
            return Ok(Err(format!("{file} does not exist at {side_name}")));
        };
        let range_text = || {
            format!(
                "{}-{}",
                js::number_to_string(from),
                js::number_to_string(to)
            )
        };
        // A line number past `u32` saturates, which is past the end of every file.
        let (line, end_line) = (from as u32, to as u32);
        let located = resolve_location(self.facts.data, side, &file, Some(line), Some(end_line));
        if located.is_err() || to > source.len() as f64 {
            return Ok(Err(format!(
                "{file}:{} is not a real range at {side_name} (file has {} lines)",
                lines.clone().unwrap_or_else(range_text),
                source.len()
            )));
        }
        let quote = get("quote");
        if let Some(quote) = quote {
            let selected = source[line as usize - 1..end_line as usize].join("\n");
            let quote = js_string(Some(quote));
            if !selected.contains(&quote) {
                return Ok(Err(format!(
                    "quote \"{quote}\" is not in {file}:{} at {side_name}",
                    range_text()
                )));
            }
        }
        Ok(Ok(ResolvedAnchor {
            side,
            file,
            line,
            end_line,
            symbol,
            quote: quote
                .filter(|quote| quote.truthy())
                .map(|quote| js_string(Some(quote))),
        }))
    }
}

/// `/^(\d+)(?:-(\d+))?$/`, as JavaScript numbers.
fn line_range(text: &str) -> Option<(f64, f64)> {
    let number = |digits: &str| {
        (!digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
            .then(|| digits.parse().unwrap_or(f64::INFINITY))
    };
    match text.split_once('-') {
        Some((from, to)) => Some((number(from)?, number(to)?)),
        None => number(text).map(|line| (line, line)),
    }
}
