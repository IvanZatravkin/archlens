use std::cmp::Ordering;

use indexmap::IndexMap;

use crate::anchors::{line_matches, resolve_location};
use crate::change_queries::preferred_site;
use archlens_core::js::{is_js_space, js_trim};
use archlens_core::model::{
    AuthoredArrowSpec, CallBinding, DecisionOperation, EdgeDelta, ExecutionBinding,
    ExecutionSnapshot, FlowLocation, FlowSide, FlowSnapshot, Location, MessageLink, NodeDelta,
    ReviewViewsData, RuntimeEvent,
};

use super::anchors::Nodes;

/// The part of a call's text that names what is called, without type arguments.
fn callee_head(text: &str) -> &str {
    let head = js_trim(text.split_once('(').map_or(text, |(head, _)| head));
    // `replace(/<[^>]*>$/, '')`: from the first `<` after the last earlier `>`.
    let cut = head.strip_suffix('>').and_then(|body| {
        let from = body.rfind('>').map_or(0, |i| i + 1);
        body[from..].find('<').map(|i| from + i)
    });
    js_trim(cut.map_or(head, |cut| &head[..cut]))
}

/// `replace(/\s+/g, ' ').trim().replace(/;$/, '').trim()`.
fn normalize_statement(text: &str) -> String {
    let words: Vec<&str> = text
        .split(is_js_space)
        .filter(|word| !word.is_empty())
        .collect();
    let joined = words.join(" ");
    js_trim(joined.strip_suffix(';').unwrap_or(&joined)).to_owned()
}

/// One arrow while it is matched against what was captured on its side.
pub(super) struct ArrowSearch<'a> {
    pub(super) data: &'a ReviewViewsData,
    pub(super) nodes_by_id: &'a Nodes<'a>,
    pub(super) side: FlowSide,
    pub(super) spec: &'a AuthoredArrowSpec,
    pub(super) to_node_id: Option<&'a str>,
    pub(super) callee_name: Option<&'a str>,
    /// The call site; none when the authored one could not be resolved.
    pub(super) site: Option<FlowLocation>,
}

impl<'a> ArrowSearch<'a> {
    /// Orders the candidates on a line by how closely each surrounds the call site.
    fn innermost_first(&self, a: &Location, b: &Location) -> Ordering {
        let Some(site) = &self.site else {
            return Ordering::Equal;
        };
        let height = |l: &Location| i64::from(l.end_line) - i64::from(l.line);
        (a.line != site.line)
            .cmp(&(b.line != site.line))
            .then_with(|| height(a).cmp(&height(b)))
            .then_with(|| site.line.abs_diff(a.line).cmp(&site.line.abs_diff(b.line)))
            .then_with(|| b.column.cmp(&a.column))
    }

    fn at_site(&self, location: &Location) -> bool {
        self.site
            .as_ref()
            .is_some_and(|site| line_matches(location, site))
    }

    fn targets(&self, target_id: Option<&str>, text: Option<&str>) -> bool {
        let target = target_id.filter(|id| !id.is_empty());
        if let (Some(to), Some(target)) = (self.to_node_id, target) {
            if target == to {
                return true;
            }
            let owned = |a: &NodeDelta, b: &NodeDelta| a.node.owner_id.as_ref() == Some(&b.node.id);
            if let (Some(to), Some(called)) =
                (self.nodes_by_id.get(to), self.nodes_by_id.get(target))
                && (owned(called, to) || owned(to, called))
            {
                return true;
            }
        }
        self.callee_name.is_some_and(|name| {
            target_id.is_some_and(|id| id.contains(name))
                || text.is_some_and(|text| callee_head(text).contains(name))
        })
    }

    /// For an arrow that names a line and no callee: the statement starting there, whole.
    fn is_statement_at_site(&self, location: &Location, text: Option<&str>) -> bool {
        let Some(site) = &self.site else {
            return false;
        };
        if self.spec.file.is_none() || self.spec.line.is_none() || self.callee_name.is_some() {
            return false;
        }
        if location.file != site.file || location.line != site.line {
            return false;
        }
        let Some(statement) = text.map(js_trim).filter(|text| !text.is_empty()) else {
            return false;
        };
        let end = location
            .line
            .max(location.end_line)
            .max(site.end_line.unwrap_or(site.line));
        resolve_location(
            self.data,
            self.side,
            &location.file,
            Some(location.line),
            Some(end),
        )
        .is_ok_and(|span| normalize_statement(statement) == normalize_statement(&span.text))
    }

    /// The message and send event of this hop, and the parameter bindings recorded at it.
    pub(super) fn execution(
        &self,
        snapshot: &'a ExecutionSnapshot,
        to_file: Option<&str>,
    ) -> (
        Option<&'a MessageLink>,
        Option<&'a RuntimeEvent>,
        Vec<&'a ExecutionBinding>,
    ) {
        let events: IndexMap<&str, &RuntimeEvent> =
            snapshot.events.iter().map(|e| (e.id.as_str(), e)).collect();
        let received_in = |m: &MessageLink| {
            events
                .get(m.receive_id.as_str())
                .map(|e| e.location.file.as_str())
        };
        let mut message = None;
        let mut event = None;
        if let Some(evidence) = self.spec.evidence.as_deref().filter(|e| !e.is_empty()) {
            message = snapshot.messages.iter().find(|m| m.id == evidence);
            event = events.get(evidence).copied();
        }
        if message.is_none() && self.site.is_some() {
            let sends: Vec<&MessageLink> = snapshot
                .messages
                .iter()
                .filter(|m| {
                    let Some(sent) = events.get(m.send_id.as_str()) else {
                        return false;
                    };
                    if !self.at_site(&sent.location) {
                        return false;
                    }
                    if let Some(name) = self.callee_name {
                        return sent.payload.as_ref().is_some_and(|p| p.contains(name))
                            || callee_head(&sent.text).contains(name);
                    }
                    if to_file.is_some_and(|f| !f.is_empty()) && received_in(m) == to_file {
                        return true;
                    }
                    self.is_statement_at_site(&sent.location, Some(&sent.text))
                })
                .collect();
            message = sends
                .iter()
                .find(|m| received_in(m) == to_file)
                .or(sends.first())
                .copied();
        }
        if let Some(message) = message {
            event = events.get(message.send_id.as_str()).copied();
        }
        if event.is_none() && self.site.is_some() {
            let mut here: Vec<&RuntimeEvent> = snapshot
                .events
                .iter()
                .filter(|e| self.at_site(&e.location))
                .collect();
            here.sort_by(|a, b| self.innermost_first(&a.location, &b.location));
            event =
                here.iter()
                    .find(|e| match (self.callee_name, self.to_node_id) {
                        (Some(name), _) => {
                            callee_head(&e.text).contains(name)
                                || e.payload.as_ref().is_some_and(|p| p.contains(name))
                        }
                        (None, Some(to)) => {
                            snapshot.procedures.iter().any(|p| {
                                p.id == e.procedure_id && p.symbol_id.as_deref() == Some(to)
                            }) || self.targets(e.endpoint.as_deref(), Some(&e.text))
                        }
                        (None, None) => false,
                    })
                    .or_else(|| {
                        here.iter()
                            .find(|e| self.is_statement_at_site(&e.location, Some(&e.text)))
                    })
                    .copied();
        }
        let mut bindings = Vec::new();
        if let Some(site) = &self.site {
            let here: Vec<&ExecutionBinding> = snapshot
                .bindings
                .iter()
                .filter(|b| self.at_site(&b.location))
                .collect();
            bindings = here
                .iter()
                .filter(|b| self.targets(Some(&b.target_id), None))
                .copied()
                .collect();
            if bindings.is_empty()
                && self.callee_name.is_none()
                && self.to_node_id.is_none()
                && self.spec.file.is_some()
                && self.spec.line.is_some()
            {
                bindings = here
                    .into_iter()
                    .filter(|b| b.location.file == site.file && b.location.line == site.line)
                    .collect();
            }
        }
        (message, event, bindings)
    }

    pub(super) fn call(&self, snapshot: &'a FlowSnapshot) -> Option<&'a CallBinding> {
        if let Some(evidence) = self.spec.evidence.as_deref().filter(|e| !e.is_empty())
            && let Some(call) = snapshot.calls.iter().find(|c| c.id == evidence)
        {
            return Some(call);
        }
        let here: Vec<&CallBinding> = snapshot
            .calls
            .iter()
            .filter(|c| self.at_site(&c.location))
            .collect();
        let targeted = here
            .iter()
            .filter(|c| self.targets(Some(&c.target_id), Some(&c.text)))
            .min_by(|a, b| self.innermost_first(&a.location, &b.location));
        if let Some(&call) = targeted {
            return Some(call);
        }
        let mut statements = here
            .iter()
            .filter(|c| self.is_statement_at_site(&c.location, Some(&c.text)));
        match (statements.next(), statements.next()) {
            (Some(&only), None) => Some(only),
            _ => None,
        }
    }

    /// The operation of this hop, with the function that holds it.
    pub(super) fn operation(
        &self,
        snapshot: &'a FlowSnapshot,
    ) -> Option<(&'a str, &'a DecisionOperation)> {
        let evidence = self.spec.evidence.as_deref().filter(|e| !e.is_empty());
        let mut operations: Vec<(&str, &DecisionOperation)> = Vec::new();
        for function in snapshot.functions.values() {
            if let Some(evidence) = evidence {
                let named = function.operations.iter().find(|o| o.id == evidence);
                operations.extend(named.map(|o| (function.id.as_str(), o)));
            } else if self
                .site
                .as_ref()
                .is_some_and(|site| function.location.file == site.file)
            {
                operations.extend(
                    function
                        .operations
                        .iter()
                        .filter(|o| self.at_site(&o.location))
                        .map(|o| (function.id.as_str(), o)),
                );
            }
        }
        operations.sort_by(|a, b| self.innermost_first(&a.1.location, &b.1.location));
        if evidence.is_some() {
            return operations.first().copied();
        }
        operations
            .iter()
            .find(|(_, o)| {
                let target = o.target_id.as_ref().or(o.written_symbol_id.as_ref());
                self.targets(target.map(String::as_str), Some(&o.text))
            })
            .or_else(|| {
                operations
                    .iter()
                    .find(|(_, o)| self.is_statement_at_site(&o.location, Some(&o.text)))
            })
            .copied()
    }

    /// The review edge of this hop, the place shown for it and that place's index.
    pub(super) fn edge(&self) -> Option<(&'a EdgeDelta, Option<&'a Location>, usize)> {
        let evidence = self.spec.evidence.as_deref();
        let mut statement = None;
        for edge in &self.data.review.edges {
            let on_side = match self.side {
                FlowSide::Base => &edge.before,
                FlowSide::Head => &edge.after,
            };
            let Some(on_side) = on_side else {
                continue;
            };
            let (side, preferred) = preferred_site(edge);
            let index = if side == self.side && on_side.evidence.get(preferred).is_some() {
                preferred
            } else {
                0
            };
            let occurrence = on_side.occurrences.as_ref().and_then(|o| o.get(index));
            let location = occurrence
                .map(|o| &o.location)
                .or(on_side.evidence.get(index));
            if evidence == Some(edge.edge.id.as_str())
                || (location.is_some_and(|l| self.at_site(l))
                    && self.targets(Some(&edge.edge.target), None))
            {
                return Some((edge, location, index));
            }
            if statement.is_none()
                && let Some(location) = location
                && self.is_statement_at_site(location, occurrence.map(|o| o.text.as_str()))
            {
                statement = Some((edge, Some(location), index));
            }
        }
        statement
    }
}
