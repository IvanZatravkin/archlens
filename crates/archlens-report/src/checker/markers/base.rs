use archlens_change::anchors::{SymbolNodeFailure, resolve_symbol_node, side_node};
use archlens_report_model::records::{ChangeStatus, FlowSide, ResolvedAnchor};

use super::super::Checker;
use super::BaseState;
use super::end_line;
use crate::engine_access::is_source_file;
use crate::engine_symbol::{SymbolPresence, presence, split_symbol_ref};
use crate::facts::{ProcedureAnchor, in_context};

impl Checker<'_> {
    pub(super) fn base_file_of<'s>(&'s self, file: &'s str) -> &'s str {
        self.facts
            .by_head
            .get(file)
            .and_then(|&i| self.facts.changed[i].previous_path.as_deref())
            .unwrap_or(file)
    }

    fn file_reached_at_base(&self, alias: Option<&str>, file: &str) -> bool {
        alias.is_some_and(|alias| in_context(self.facts, FlowSide::Base, alias, file, None))
    }

    pub(super) fn reached_at_base(&self, r: &ResolvedAnchor, alias: Option<&str>) -> bool {
        if r.side == FlowSide::Base {
            return self.reached(r, alias);
        }
        let file = self.base_file_of(&r.file);
        let quote = r.quote.as_deref();
        let nodes = &self.facts.data.review.nodes;
        if let Some(symbol) = r.symbol.as_deref() {
            let reference = split_symbol_ref(symbol);
            let qualified = reference.as_ref().map_or(symbol, |r| &r.qualified_name);
            let base_symbol = format!("{file}#{qualified}");
            if let Ok(node) = resolve_symbol_node(nodes, FlowSide::Base, &base_symbol, None) {
                return side_node(node, FlowSide::Base).is_some_and(|s| {
                    self.procedure_reached(
                        FlowSide::Base,
                        alias,
                        ProcedureAnchor {
                            file: &s.file,
                            line: s.location.line,
                            end_line: s.location.end_line,
                            symbol: Some(&node.node.id),
                            quote,
                        },
                    )
                });
            }
            if !is_source_file(file) {
                let engine = self.engines.engine_for(FlowSide::Base);
                let SymbolPresence::Found { entity } = presence(engine.as_deref(), file, qualified)
                else {
                    return false;
                };
                return self.procedure_reached(
                    FlowSide::Base,
                    alias,
                    ProcedureAnchor {
                        file,
                        line: entity.location.line,
                        end_line: end_line(&entity),
                        symbol: Some(&base_symbol),
                        quote,
                    },
                );
            }
            return false;
        }
        if let Some(quote) = quote {
            let Some(source) = self.facts.lines(FlowSide::Base, file) else {
                return false;
            };
            let source = source.join("\n");
            let Some(at) = source.find(quote) else {
                return false;
            };
            let after = at + source[at..].chars().next().map_or(1, char::len_utf8);
            if source.get(after..).is_some_and(|rest| rest.contains(quote)) {
                return self.file_reached_at_base(alias, file);
            }
            let line = |end: usize| source[..end].split('\n').count() as u32;
            return self.procedure_reached(
                FlowSide::Base,
                alias,
                ProcedureAnchor {
                    file,
                    line: line(at),
                    end_line: line(at + quote.len()),
                    symbol: None,
                    quote: Some(quote),
                },
            );
        }
        if !self.facts.by_head.contains_key(&r.file) {
            let base = ResolvedAnchor {
                side: FlowSide::Base,
                ..r.clone()
            };
            return self.reached(&base, alias);
        }
        self.file_reached_at_base(alias, file)
    }

    pub(super) fn symbol_state_at_base(&mut self, file: &str, qualified: &str) -> BaseState {
        if self.facts.lines(FlowSide::Base, file).is_none()
            && !self.side_inventory_has(FlowSide::Base, file)
        {
            return BaseState::Absent;
        }
        let nodes = &self.facts.data.review.nodes;
        match resolve_symbol_node(nodes, FlowSide::Base, qualified, Some(file)) {
            Ok(_) => return BaseState::Existed,
            Err((SymbolNodeFailure::Ambiguous, reason)) => return BaseState::Unknown(reason),
            Err(_) => {}
        }
        let engine = self.engines.engine_for(FlowSide::Base);
        match presence(engine.as_deref(), file, qualified) {
            SymbolPresence::Found { .. } => BaseState::Existed,
            SymbolPresence::Absent => BaseState::Absent,
            SymbolPresence::Unknown { reason } => BaseState::Unknown(reason),
        }
    }

    pub(super) fn existed_at_base(&mut self, r: &ResolvedAnchor) -> BaseState {
        if r.side == FlowSide::Base {
            return BaseState::Existed;
        }
        let added = self
            .facts
            .by_head
            .get(&r.file)
            .is_some_and(|&i| self.facts.changed[i].status == ChangeStatus::Added);
        if added {
            return BaseState::Absent;
        }
        let Some(symbol) = r.symbol.as_deref() else {
            return BaseState::Existed;
        };
        let file = self.base_file_of(&r.file).to_string();
        let reference = split_symbol_ref(symbol);
        let qualified = reference.as_ref().map_or(symbol, |r| &r.qualified_name);
        self.symbol_state_at_base(&file, qualified)
    }
}
