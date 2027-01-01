//! Resolving one authored anchor to lines of a captured file, or saying why it cannot be.

use std::sync::LazyLock;

use archlens_change::anchors::{SymbolNodeFailure, resolve_symbol_node, side_node};
use regex::Regex;

use super::Checker;
use crate::anchor_select::{SelectSpec, SelectedLines, select_lines};
use crate::engine_access::{ResolvedQueryEntity, is_source_file, resolve_query_anchor};
use crate::engine_symbol::{SymbolPresence, presence, split_symbol_ref};
use archlens_report_model::doc::{Raw, RawMap, ReportFileError};
use archlens_report_model::js_raw::{js_length, js_string, not_a_function};
use archlens_report_model::records::{FlowSide, ResolvedAnchor};
use archlens_report_model::text_scan::pattern;

mod ranges;

const ANCHOR_KEYS: [&str; 8] = [
    "at", "file", "lines", "match", "query", "quote", "symbol", "within",
];

/// `${list.at}`: `at` of a list is `Array.prototype.at`.
const ARRAY_AT: &str = "function at() { [native code] }";

static LINES: LazyLock<Regex> = LazyLock::new(|| pattern(r"^([0-9]+)(?:-([0-9]+))?$"));

/// The lines an anchor names so far.
#[derive(Default)]
struct Target<'r> {
    /// The authored or derived file.
    file: Option<&'r Raw>,
    /// A file derived from a symbol or a query replaces the authored one.
    found: Option<String>,
    range: Option<(f64, f64)>,
    symbol: Option<String>,
}

impl Target<'_> {
    fn file(&self) -> Option<String> {
        match &self.found {
            Some(found) => Some(found.clone()).filter(|f| !f.is_empty()),
            None => self.file.filter(|f| f.truthy()).map(|f| js_string(Some(f))),
        }
    }
}

impl Checker<'_> {
    pub(super) fn side_inventory_has(&mut self, side: FlowSide, file: &str) -> bool {
        let slot = usize::from(side == FlowSide::Head);
        if self.inventory[slot].is_none() {
            let data = self.facts.data;
            let inventory = match side {
                FlowSide::Base => &data.review.base.inventory,
                FlowSide::Head => &data.review.head.inventory,
            };
            let artifacts = data.artifacts.iter().filter_map(|artifact| {
                let entry = match side {
                    FlowSide::Head => artifact.after.as_ref(),
                    FlowSide::Base => artifact.before.as_ref(),
                };
                entry.map(|e| e.path.clone())
            });
            self.inventory[slot] = Some(inventory.iter().cloned().chain(artifacts).collect());
        }
        self.inventory[slot]
            .as_ref()
            .is_some_and(|set| set.contains(file))
    }

    /// Leaves the entity of a query anchor in `last_query`.
    pub(super) fn resolve(&mut self, anchor: Option<&Raw>, what: &str) -> Option<ResolvedAnchor> {
        self.last_query = None;
        let map = match anchor {
            Some(Raw::Map(map)) => map,
            Some(Raw::List(list)) => {
                let keys: Vec<String> = (0..list.items.len()).map(|i| i.to_string()).collect();
                if !keys.is_empty() {
                    self.failed(what, format!("anchor has unknown keys {}", keys.join(", ")));
                }
                self.failed(
                    what,
                    format!("anchor.at must be base or head (got {ARRAY_AT})"),
                );
                return None;
            }
            _ => {
                self.failed(what, "anchor missing");
                return None;
            }
        };
        let extra: Vec<&str> = map
            .iter()
            .map(|(key, _)| key)
            .filter(|key| !ANCHOR_KEYS.contains(key))
            .collect();
        if !extra.is_empty() {
            self.failed(
                what,
                format!("anchor has unknown keys {}", extra.join(", ")),
            );
        }
        let at = map.get("at").filter(|at| **at != Raw::Null);
        let side = match at {
            Some(at) => at.as_str(),
            None => self.single.then_some("head"),
        };
        let side = match side {
            Some("base") => FlowSide::Base,
            Some("head") => FlowSide::Head,
            _ => {
                let got = js_string(at);
                self.failed(what, format!("anchor.at must be base or head (got {got})"));
                return None;
            }
        };
        let mut target = Target {
            file: map.get("file"),
            ..Target::default()
        };
        if let Some(lines) = map.get("lines") {
            let text = js_string(Some(lines));
            let Some(found) = LINES.captures(&text) else {
                self.failed(what, format!("lines \"{text}\" is not N or N-M"));
                return None;
            };
            let number = |i: usize| {
                found
                    .get(i)
                    .map(|m| m.as_str().parse().unwrap_or(f64::INFINITY))
            };
            let first = number(1)?;
            target.range = Some((first, number(2).unwrap_or(first)));
        }
        let mut query_entity = None;
        if let Some(query) = map.get("query") {
            query_entity = Some(self.resolve_query(map, query, side, &mut target, what)?);
        }
        if map.get("within").is_some() || map.get("match").is_some() {
            self.resolve_selection(map, side, &mut target, what)?;
        }
        if let Some(symbol) = map.get("symbol").filter(|s| s.truthy()) {
            self.resolve_symbol(map, symbol, side, &mut target, what)?;
        }
        let resolved = self.resolve_range(map, side, target, what)?;
        self.last_query = query_entity;
        Some(resolved)
    }

    fn resolve_query(
        &mut self,
        map: &RawMap,
        query: &Raw,
        side: FlowSide,
        target: &mut Target<'_>,
        what: &str,
    ) -> Option<ResolvedQueryEntity> {
        let combined = ["file", "lines", "symbol", "within", "match"]
            .iter()
            .any(|key| map.contains_key(key));
        if combined {
            self.failed(
                what,
                "query selects file and lines itself: do not combine it with file, lines, symbol, within, or match",
            );
            return None;
        }
        let Some(engine) = self.engines.engine_for(side) else {
            let side = side.as_str();
            self.failed(
                what,
                format!("no engine provider is available at {side} for query anchor"),
            );
            return None;
        };
        match resolve_query_anchor(&engine, query) {
            Ok(found) => {
                target.found = Some(found.file);
                target.range = Some((f64::from(found.line), f64::from(found.end_line)));
                Some(found.entity)
            }
            Err(message) => {
                self.failed(what, message);
                None
            }
        }
    }

    /// `within` and `match`.
    fn resolve_selection(
        &mut self,
        map: &RawMap,
        side: FlowSide,
        target: &mut Target<'_>,
        what: &str,
    ) -> Option<()> {
        if map.contains_key("lines") || map.get("symbol").is_some_and(Raw::truthy) {
            self.failed(
                what,
                "within and match select the lines themselves: give file with them, not lines or symbol",
            );
            return None;
        }
        let Some(authored) = map.get("file").filter(|f| f.truthy()) else {
            self.failed(what, "within and match need file");
            return None;
        };
        let file = js_string(Some(authored));
        let Some(source) = self.facts.lines(side, &file) else {
            self.failed(what, format!("{file} does not exist at {}", side.as_str()));
            return None;
        };
        if map.contains_key("within") && authored.as_str().is_none() {
            let error = not_a_function(Some(authored), "file", "lastIndexOf");
            self.throw(error);
            return None;
        }
        let within = map.get("within").map(|w| js_string(Some(w)));
        let matching = map.get("match");
        let needle = matching.map(|m| js_string(Some(m)));
        let matching_length = match matching {
            None | Some(Raw::Str(_) | Raw::Null) => None,
            value => {
                let length = js_length(value);
                Some(self.caught(length)?.unwrap_or(f64::NAN))
            }
        };
        let selected = select_lines(
            &file,
            &source.join("\n"),
            SelectSpec {
                within: within.as_deref(),
                matching: needle.as_deref(),
                matching_length,
            },
        );
        // `null.length` is read as soon as the text "null" is found.
        if matching == Some(&Raw::Null)
            && !matches!(&selected, Err(reason) if reason.starts_with("match \"null\" matches nothing")
                || reason.starts_with("within "))
        {
            self.throw(ReportFileError(
                "Cannot read properties of null (reading 'length')".into(),
            ));
            return None;
        }
        match selected {
            Ok(SelectedLines {
                start_line,
                end_line,
            }) => {
                target.range = Some((f64::from(start_line), f64::from(end_line)));
                Some(())
            }
            Err(reason) => {
                self.failed(what, reason);
                None
            }
        }
    }

    fn resolve_symbol(
        &mut self,
        map: &RawMap,
        symbol: &Raw,
        side: FlowSide,
        target: &mut Target<'_>,
        what: &str,
    ) -> Option<()> {
        if !matches!(symbol, Raw::Str(_) | Raw::List(_)) {
            self.throw(not_a_function(Some(symbol), "rawSymbol", "indexOf"));
            return None;
        }
        let name = js_string(Some(symbol));
        let at = side.as_str();
        let authored = map.get("file").filter(|f| f.truthy());
        let authored_name = authored.map(|f| js_string(Some(f)));
        // A file that is not text equals no node's file.
        let filter = authored.map(|f| f.as_str().unwrap_or("\0"));
        let lines = js_string(map.get("lines"));
        let nodes = &self.facts.data.review.nodes;
        let found = match symbol.as_str() {
            Some(symbol) => resolve_symbol_node(nodes, side, symbol, filter),
            // A list is identical to no node's id or name.
            None => Err((
                SymbolNodeFailure::NotFound,
                format!("Symbol \"{name}\" not found on {at} revision"),
            )),
        };
        let (kind, reason) = match found {
            Ok(node) => {
                let source = side_node(node, side)?;
                if let Some(file) = authored
                    && file.as_str() != Some(&source.file)
                {
                    let message = format!(
                        "symbol is in {}, not {}",
                        source.file,
                        js_string(Some(file))
                    );
                    self.failed(what, message);
                    return None;
                }
                target.found = Some(source.file.clone());
                target.symbol = Some(node.node.id.clone());
                let (a, b) = (source.location.line, source.location.end_line);
                return self.within_symbol(target, (a, b), &lines, &name, side, what);
            }
            Err(failure) => failure,
        };
        if kind == SymbolNodeFailure::Ambiguous {
            self.unknown(what, format!("symbol {name} at {at}: {reason}"));
            return None;
        }
        let reference = symbol.as_str().and_then(split_symbol_ref);
        let target_file = reference
            .as_ref()
            .map(|r| r.file.clone())
            .or_else(|| authored_name.clone());
        let target_file = match target_file {
            Some(file) if !is_source_file(&file) => file,
            _ => {
                self.failed(
                    what,
                    format!("symbol {name} does not exist at {at}: {reason}"),
                );
                return None;
            }
        };
        if let Some(file) = authored
            && file.as_str() != Some(&target_file)
        {
            let message = format!("symbol is in {target_file}, not {}", js_string(Some(file)));
            self.failed(what, message);
            return None;
        }
        if self.facts.lines(side, &target_file).is_none()
            && !self.side_inventory_has(side, &target_file)
        {
            let message = format!(
                "symbol {name} does not exist at {at}: {target_file} does not exist at {at}"
            );
            self.failed(what, message);
            return None;
        }
        let qualified = reference.map_or_else(|| name.clone(), |r| r.qualified_name);
        let engine = self.engines.engine_for(side);
        match presence(engine.as_deref(), &target_file, &qualified) {
            SymbolPresence::Found { entity } => {
                let file = entity.location.file.clone();
                target.symbol = Some(format!("{file}#{qualified}"));
                target.found = Some(file);
                let a = entity.location.line;
                let b = entity.location.end_line.unwrap_or(a);
                self.within_symbol(target, (a, b), &lines, &name, side, what)
            }
            SymbolPresence::Unknown { reason } => {
                self.unknown(what, format!("symbol {name} at {at}: {reason}"));
                None
            }
            SymbolPresence::Absent => {
                self.failed(what, format!("symbol {name} does not exist at {at}"));
                None
            }
        }
    }

    /// Authored lines must lie inside the symbol; without them the symbol's lines are meant.
    fn within_symbol(
        &mut self,
        target: &mut Target<'_>,
        (a, b): (u32, u32),
        lines: &str,
        name: &str,
        side: FlowSide,
        what: &str,
    ) -> Option<()> {
        let symbol = (f64::from(a), f64::from(b));
        if let Some((first, last)) = target.range
            && (first < symbol.0 || last > symbol.1)
        {
            let at = side.as_str();
            let message = format!("lines {lines} are outside {name} ({a}-{b}) at {at}");
            self.failed(what, message);
            return None;
        }
        target.range.get_or_insert(symbol);
        Some(())
    }
}
