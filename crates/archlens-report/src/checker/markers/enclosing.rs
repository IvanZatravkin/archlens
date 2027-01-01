use archlens_change::anchors::{resolve_symbol_node, side_node};
use archlens_core::NodeDelta;
use archlens_types::ts_types::EngineEntity;

use super::super::Checker;
use super::{Anchored, BaseState, end_line, has_clean_rust_module};
use crate::engine_access::ResolvedQueryEntity;
use archlens_report_model::records::{FlowSide, ResolvedAnchor};

/// A head declaration enclosing an anchor, and whether base has it too.
struct Enclosing {
    label: String,
    existed: bool,
}

/// `qualifiedName ?? name ?? ''`.
fn entity_key(entity: &EngineEntity) -> &str {
    entity
        .qualified_name
        .as_deref()
        .or(entity.name.as_deref())
        .unwrap_or_default()
}

fn is_declaration(query: &ResolvedQueryEntity) -> bool {
    query.kind == "declaration" || query.kind == "member"
}

/// `n.id` from its `#` on, or its last character, as `id.slice(id.indexOf('#'))` reads.
fn id_suffix(id: &str) -> &str {
    let start = id
        .find('#')
        .unwrap_or_else(|| id.char_indices().next_back().map_or(0, |(i, _)| i));
    &id[start..]
}

impl Checker<'_> {
    /// The head declarations a query anchor selects or that most narrowly enclose a line anchor.
    fn enclosing_head_declarations(&self, a: &Anchored) -> Vec<Enclosing> {
        let r = &a.r;
        let base_file = self.base_file_of(&r.file);
        if let Some(query) = a.query.as_ref().filter(|q| is_declaration(q))
            && let Some(found) = self.queried_declaration(r, query, base_file)
        {
            return found;
        }
        let narrowest = self.narrowest_nodes(r, base_file);
        if !narrowest.is_empty() {
            return narrowest;
        }
        let rust_enabled = self
            .options
            .is_some_and(|o| o.parsers.rust || o.engines.head.is_some());
        if r.file.ends_with(".rs") && rust_enabled {
            return self.narrowest_rust_entities(r, base_file);
        }
        Vec::new()
    }

    /// `None` when no TypeScript node answers to the queried name.
    fn queried_declaration(
        &self,
        r: &ResolvedAnchor,
        query: &ResolvedQueryEntity,
        base_file: &str,
    ) -> Option<Vec<Enclosing>> {
        let key = query
            .qualified_name
            .as_deref()
            .or(query.name.as_deref())
            .unwrap_or_default();
        let or_file = || if key.is_empty() { &r.file } else { key }.to_string();
        if r.file.ends_with(".rs") {
            let base = self.engines.engine_for(FlowSide::Base);
            if !has_clean_rust_module(base.as_deref(), base_file) {
                return Some(Vec::new());
            }
            let existed = key.is_empty()
                || base.iter().any(|engine| {
                    engine.entities(&query.kind).any(|d| {
                        d.location.file == base_file
                            && d.subkind.as_deref().unwrap_or_default() == query.subkind
                            && entity_key(d) == key
                    })
                });
            return Some(vec![Enclosing {
                label: or_file(),
                existed,
            }]);
        }
        if key.is_empty() {
            return Some(vec![Enclosing {
                label: r.file.clone(),
                existed: true,
            }]);
        }
        let nodes = &self.facts.data.review.nodes;
        let qualified_id = format!("{}#{}:{key}", r.file, query.subkind);
        let head = nodes.iter().find(|n| {
            side_node(n, FlowSide::Head).is_some_and(|s| {
                s.kind != "file"
                    && s.file == r.file
                    && (s.qualified_name == key || n.node.id == qualified_id)
            })
        })?;
        let same_id = format!("{base_file}{}", id_suffix(&head.node.id));
        let member_of = |n: &NodeDelta| {
            ["method", "property", "constructor"]
                .iter()
                .any(|kind| n.node.id == format!("{base_file}#{kind}:{key}"))
        };
        let existed = resolve_symbol_node(nodes, FlowSide::Base, &same_id, None).is_ok()
            || nodes.iter().any(|n| {
                side_node(n, FlowSide::Base).is_some_and(|s| {
                    s.kind != "file"
                        && s.file == base_file
                        && (s.qualified_name == key || (query.kind == "member" && member_of(n)))
                })
            });
        Some(vec![Enclosing {
            label: key.to_string(),
            existed,
        }])
    }

    fn narrowest_nodes(&self, r: &ResolvedAnchor, base_file: &str) -> Vec<Enclosing> {
        let nodes = &self.facts.data.review.nodes;
        let enclosing: Vec<_> = nodes
            .iter()
            .filter_map(|n| side_node(n, FlowSide::Head).map(|s| (n, s)))
            .filter(|(_, s)| {
                s.kind != "file"
                    && s.file == r.file
                    && s.location.line <= r.line
                    && s.location.end_line >= r.end_line
            })
            .collect();
        let span = |s: &archlens_core::SourceNode| {
            i64::from(s.location.end_line) - i64::from(s.location.line)
        };
        let Some(min) = enclosing.iter().map(|(_, s)| span(s)).min() else {
            return Vec::new();
        };
        enclosing
            .iter()
            .filter(|(_, s)| span(s) == min)
            .map(|(n, s)| {
                let at_base = format!("{base_file}{}", id_suffix(&n.node.id));
                Enclosing {
                    label: if s.name.is_empty() {
                        n.node.id.clone()
                    } else {
                        s.name.clone()
                    },
                    existed: resolve_symbol_node(nodes, FlowSide::Base, &at_base, None).is_ok(),
                }
            })
            .collect()
    }

    fn narrowest_rust_entities(&self, r: &ResolvedAnchor, base_file: &str) -> Vec<Enclosing> {
        let Some(head) = self.engines.engine_for(FlowSide::Head) else {
            return Vec::new();
        };
        if !has_clean_rust_module(Some(&head), &r.file) {
            return Vec::new();
        }
        let enclosing: Vec<&EngineEntity> = head
            .entities("declaration")
            .chain(head.entities("member"))
            .filter(|d| {
                d.location.file == r.file && d.location.line <= r.line && end_line(d) >= r.end_line
            })
            .collect();
        let span = |d: &EngineEntity| i64::from(end_line(d)) - i64::from(d.location.line);
        let Some(min) = enclosing.iter().map(|d| span(d)).min() else {
            return Vec::new();
        };
        let base = self.engines.engine_for(FlowSide::Base);
        let Some(base) = base.filter(|b| has_clean_rust_module(Some(b), base_file)) else {
            return Vec::new();
        };
        let base_entities: Vec<&EngineEntity> = base
            .entities("declaration")
            .chain(base.entities("member"))
            .filter(|d| d.location.file == base_file)
            .collect();
        enclosing
            .into_iter()
            .filter(|d| span(d) == min)
            .map(|d| {
                let key = entity_key(d);
                Enclosing {
                    label: if key.is_empty() { &d.id } else { key }.to_string(),
                    existed: key.is_empty()
                        || base_entities.iter().any(|b| {
                            b.kind == d.kind && b.subkind == d.subkind && entity_key(b) == key
                        }),
                }
            })
            .collect()
    }

    /// A new enclosing declaration can make a line or query anchor `added` inside an existing file.
    pub(super) fn existed_at_base_for_added(&mut self, a: &Anchored) -> BaseState {
        let state = self.existed_at_base(&a.r);
        if !matches!(state, BaseState::Existed) || a.r.symbol.is_some() {
            return state;
        }
        let query_name = a
            .query
            .as_ref()
            .filter(|q| is_declaration(q))
            .and_then(|q| q.qualified_name.as_deref().or(q.name.as_deref()))
            .filter(|name| !name.is_empty());
        if let Some(name) = query_name {
            let file = self.base_file_of(&a.r.file).to_string();
            return self.symbol_state_at_base(&file, name);
        }
        let declarations = self.enclosing_head_declarations(a);
        if declarations.is_empty() {
            state
        } else if declarations.iter().any(|d| d.existed) {
            BaseState::Existed
        } else {
            BaseState::Absent
        }
    }

    pub(super) fn what_existed(&self, a: &Anchored) -> String {
        if let Some(symbol) = &a.r.symbol {
            return symbol.clone();
        }
        self.enclosing_head_declarations(a)
            .into_iter()
            .next()
            .map_or_else(|| a.r.file.clone(), |d| d.label)
    }
}
