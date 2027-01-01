use serde_json::{Map, Value, json};

use super::super::extract_scopes::{Binding, BindingKind, Scope, ScopeKind};
use super::super::imports::Symbol;
use archlens_types::ts_types::{EngineEntity, EngineRelation};

/// Why a call has no target.
pub(super) struct Rejection {
    pub(super) reason: &'static str,
    pub(super) detail: Option<String>,
    pub(super) candidate_count: Option<usize>,
}

pub(super) fn rejection(reason: &'static str) -> Rejection {
    Rejection {
        reason,
        detail: None,
        candidate_count: None,
    }
}

pub(super) fn explained(reason: &'static str, detail: impl Into<String>) -> Rejection {
    Rejection {
        detail: Some(detail.into()),
        ..rejection(reason)
    }
}

pub(super) fn counted(reason: &'static str, detail: Option<String>, count: usize) -> Rejection {
    Rejection {
        reason,
        detail,
        candidate_count: Some(count),
    }
}

pub(super) struct Site<'a>(pub(super) &'a EngineEntity);

impl Site<'_> {
    fn relation(&self, attrs: Map<String, Value>, resolved: bool) -> EngineRelation {
        EngineRelation {
            kind: "calls".to_string(),
            from: self.0.id.clone(),
            to: None,
            to_text: None,
            external: None,
            site: None,
            provider: self.0.provider.clone(),
            location: self.0.location.clone(),
            certainty: "syntax".to_string(),
            resolved,
            attrs: Some(Value::Object(attrs)),
        }
    }

    /// A dispatch failure names the callee by the site's own name unless one is given.
    pub(super) fn failed_named(
        &self,
        text: &str,
        why: Rejection,
        callee: Option<&str>,
    ) -> EngineRelation {
        let callee = callee.or_else(|| {
            (why.reason == "dispatch")
                .then_some(self.0.name.as_deref())
                .flatten()
        });
        let mut attrs = Map::new();
        attrs.insert("reason".into(), json!(why.reason));
        if let Some(callee) = callee.filter(|callee| !callee.is_empty()) {
            attrs.insert("calleeName".into(), json!(callee));
        }
        if let Some(detail) = why.detail {
            attrs.insert("detail".into(), json!(detail));
        }
        if let Some(count) = why.candidate_count {
            attrs.insert("candidateCount".into(), json!(count));
        }
        EngineRelation {
            to_text: Some(text.to_string()),
            ..self.relation(attrs, false)
        }
    }

    pub(super) fn failed(&self, text: &str, why: Rejection) -> EngineRelation {
        self.failed_named(text, why, None)
    }

    pub(super) fn outside(&self, text: &str, reason: &str) -> EngineRelation {
        let mut attrs = Map::new();
        attrs.insert("reason".into(), json!(reason));
        EngineRelation {
            external: Some(true),
            to_text: Some(text.to_string()),
            ..self.relation(attrs, true)
        }
    }

    pub(super) fn external(&self, text: &str) -> EngineRelation {
        self.outside(text, "external")
    }

    pub(super) fn target(
        &self,
        id: &str,
        file: &str,
        name: &str,
        qualified: &str,
    ) -> EngineRelation {
        let mut attrs = Map::new();
        attrs.insert("targetFile".into(), json!(file));
        attrs.insert("targetName".into(), json!(name));
        attrs.insert("targetQualifiedName".into(), json!(qualified));
        EngineRelation {
            to: Some(id.to_string()),
            ..self.relation(attrs, true)
        }
    }

    pub(super) fn symbol(&self, text: &str, symbol: &Symbol) -> EngineRelation {
        match symbol {
            Symbol::External { .. } => self.external(text),
            Symbol::Failed(failure) => self.failed(
                text,
                Rejection {
                    reason: failure.reason,
                    detail: Some(failure.detail.clone()),
                    candidate_count: failure.candidate_count,
                },
            ),
            Symbol::Resolved {
                file,
                name,
                entity_id,
                qualified_name,
            } => self.target(
                entity_id,
                file,
                name,
                qualified_name.as_deref().unwrap_or(name),
            ),
        }
    }
}

/// Whether a later star import may have replaced the name.
pub(super) fn star_applies(scope: &Scope, bindings: &[&Binding], order: Option<i64>) -> bool {
    let star = scope.last_star_import_order;
    if scope.kind != ScopeKind::Module || star < 0 || order.is_some_and(|order| order < star) {
        return false;
    }
    let latest = bindings
        .iter()
        .filter(|b| !b.conditional && b.kind != BindingKind::Del)
        .map(|b| b.order)
        .max();
    latest.map_or(bindings.is_empty(), |latest| latest < star)
}

pub(super) fn choose<'s>(
    scope: &Scope,
    bindings: &[&'s Binding],
    attribute: bool,
    order: Option<i64>,
) -> Result<&'s Binding, Rejection> {
    if star_applies(scope, bindings, order) {
        return Err(rejection("star-import"));
    }
    let targets: Vec<&Binding> = bindings
        .iter()
        .copied()
        .filter(|b| {
            matches!(
                b.kind,
                BindingKind::Def | BindingKind::Class | BindingKind::Import
            )
        })
        .collect();
    let writes = bindings.iter().any(|b| {
        matches!(
            b.kind,
            BindingKind::Assign | BindingKind::Del | BindingKind::Loop
        )
    });
    if !targets.is_empty() && writes {
        return Err(rejection("reassigned"));
    }
    if targets.iter().any(|b| b.conditional) {
        return Err(rejection("conditional-import"));
    }
    match targets.as_slice() {
        [only] => return Ok(only),
        [] => {}
        many => {
            return if attribute && many.iter().all(|b| b.kind == BindingKind::Import) {
                Ok(many[0])
            } else {
                Err(counted("ambiguous", None, many.len()))
            };
        }
    }
    let local = bindings.iter().any(|b| {
        matches!(
            b.kind,
            BindingKind::Param | BindingKind::Loop | BindingKind::Assign
        ) || (scope.kind != ScopeKind::Module && b.kind == BindingKind::Del)
    });
    Err(if local {
        explained("dynamic", "call target is a local variable or parameter")
    } else {
        rejection("unresolved")
    })
}
