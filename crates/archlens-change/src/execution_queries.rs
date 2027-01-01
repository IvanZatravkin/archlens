//! `changedPlacements` and `runtimeDeltas`, with what they call, from `src/execution/queries.ts`.
//! @feature decision-and-execution-analysis

use indexmap::{IndexMap, IndexSet};

use archlens_core::js::{js_cmp, locale_compare};
use archlens_core::model::{
    ExecutionContext, ExecutionData, ExecutionSnapshot, MessageLink, RuntimeEvent,
};

// @topic points-to-execution
#[derive(Clone, Debug)]
pub struct ContextMembership {
    pub context: ExecutionContext,
    pub before: bool,
    pub after: bool,
    /// The TypeScript `Status` string.
    pub status: String,
}

// @topic points-to-execution
#[derive(Clone, Debug)]
pub struct ChangedPlacement {
    pub symbol_id: String,
    pub memberships: Vec<ContextMembership>,
}

type ContextsBySymbol<'a> = IndexMap<&'a str, IndexSet<&'a str>>;

fn reachable_contexts_by_symbol(snapshot: &ExecutionSnapshot) -> ContextsBySymbol<'_> {
    let mut symbols_by_procedure: IndexMap<&str, IndexSet<&str>> = IndexMap::new();
    for procedure in &snapshot.procedures {
        let symbols = symbols_by_procedure
            .entry(procedure.id.as_str())
            .or_default();
        symbols.insert(procedure.id.as_str());
        symbols.extend(procedure.symbol_id.as_deref());
    }
    let mut contexts_by_symbol = ContextsBySymbol::new();
    for row in &snapshot.reachable {
        for symbol in symbols_by_procedure
            .get(row.procedure_id.as_str())
            .into_iter()
            .flatten()
        {
            contexts_by_symbol
                .entry(*symbol)
                .or_default()
                .insert(row.context_id.as_str());
        }
    }
    contexts_by_symbol
}

fn context_memberships(
    before: Option<&IndexSet<&str>>,
    after: Option<&IndexSet<&str>>,
    contexts: &IndexMap<&str, &ExecutionContext>,
) -> Vec<ContextMembership> {
    let ids: IndexSet<&str> = [before, after]
        .into_iter()
        .flatten()
        .flatten()
        .copied()
        .collect();
    let mut memberships: Vec<ContextMembership> = ids
        .into_iter()
        .filter_map(|id| {
            let context = *contexts.get(id)?;
            let was = before.is_some_and(|set| set.contains(id));
            let is = after.is_some_and(|set| set.contains(id));
            let status = if !was {
                "added"
            } else if !is {
                "removed"
            } else {
                "unchanged"
            };
            Some(ContextMembership {
                context: context.clone(),
                before: was,
                after: is,
                status: status.to_owned(),
            })
        })
        .collect();
    memberships.sort_by(|a, b| {
        locale_compare(&a.context.kind, &b.context.kind)
            .then_with(|| locale_compare(&a.context.label, &b.context.label))
    });
    memberships
}

// @topic points-to-execution
pub fn changed_placements(data: &ExecutionData) -> Vec<ChangedPlacement> {
    let before = reachable_contexts_by_symbol(&data.base);
    let after = reachable_contexts_by_symbol(&data.head);
    let contexts: IndexMap<&str, &ExecutionContext> = data
        .base
        .contexts
        .iter()
        .chain(&data.head.contexts)
        .map(|context| (context.id.as_str(), context))
        .collect();
    let ids: IndexSet<&str> = data
        .base
        .procedures
        .iter()
        .chain(&data.head.procedures)
        .filter(|p| p.kind != "module")
        .filter_map(|p| p.symbol_id.as_deref().filter(|id| !id.is_empty()))
        .collect();
    ids.into_iter()
        .map(|id| ChangedPlacement {
            symbol_id: id.to_owned(),
            memberships: context_memberships(before.get(id), after.get(id), &contexts),
        })
        .filter(|placement| {
            placement
                .memberships
                .iter()
                .any(|m| m.status != "unchanged")
        })
        .collect()
}

// @topic points-to-execution
#[derive(Clone, Debug)]
pub struct RuntimeChanges {
    /// `added`, `removed` or `retained`.
    pub topology: &'static str,
    pub send: bool,
    pub handler: bool,
    pub movement: bool,
}

// @topic points-to-execution
/// One runtime effect on both sides: a spawn or the like, or a message route.
#[derive(Clone, Debug)]
pub struct RuntimeDelta<'a> {
    pub id: String,
    pub kind: &'a str,
    /// The TypeScript `Status` string.
    pub status: &'static str,
    pub before: Option<&'a RuntimeEvent>,
    pub after: Option<&'a RuntimeEvent>,
    pub before_link: Option<&'a MessageLink>,
    pub after_link: Option<&'a MessageLink>,
    /// Only for messages.
    pub changes: Option<RuntimeChanges>,
}

#[derive(Clone, Copy)]
struct Row<'a> {
    kind: &'a str,
    event: &'a RuntimeEvent,
    link: Option<&'a MessageLink>,
    receiver: Option<&'a RuntimeEvent>,
}

/// The rows of one side by the source sites they join.
fn route_rows(snapshot: &ExecutionSnapshot) -> IndexMap<String, Vec<Row<'_>>> {
    let events: IndexMap<&str, &RuntimeEvent> =
        snapshot.events.iter().map(|e| (e.id.as_str(), e)).collect();
    let mut groups: IndexMap<String, Vec<Row>> = IndexMap::new();
    for event in &snapshot.events {
        let kind = event.kind.as_str();
        if matches!(kind, "spawn" | "await" | "terminate" | "close" | "schedule") {
            let key = [
                kind,
                &event.context_id,
                &event.procedure_id,
                event.target_context_id.as_deref().unwrap_or_default(),
                &event.text,
            ]
            .join("|");
            groups.entry(key).or_default().push(Row {
                kind,
                event,
                link: None,
                receiver: None,
            });
        }
    }
    for link in &snapshot.messages {
        let sent = events.get(link.send_id.as_str());
        let received = events.get(link.receive_id.as_str());
        if let (Some(&event), Some(&receiver)) = (sent, received) {
            let key = [
                "message",
                &link.source_context,
                &link.target_context,
                &event.procedure_id,
                receiver
                    .callback_id
                    .as_ref()
                    .unwrap_or(&receiver.procedure_id),
                &link.channel_id,
            ]
            .join("|");
            groups.entry(key).or_default().push(Row {
                kind: "message",
                event,
                link: Some(link),
                receiver: Some(receiver),
            });
        }
    }
    for group in groups.values_mut() {
        group.sort_by(|a, b| {
            let (a, b) = (&a.event.location, &b.event.location);
            locale_compare(&a.file, &b.file) // localeCompare
                .then(a.line.cmp(&b.line))
                .then(a.column.cmp(&b.column))
        });
    }
    groups
}

fn runtime_delta<'a>(
    id: String,
    before: Option<Row<'a>>,
    after: Option<Row<'a>>,
) -> Option<RuntimeDelta<'a>> {
    let kind = after.or(before)?.kind;
    let pair = before.zip(after);
    let receiver_text = |row: Row<'a>| row.receiver.map(|r| r.text.as_str());
    let changes = RuntimeChanges {
        topology: match (before, after) {
            (None, _) => "added",
            (_, None) => "removed",
            _ => "retained",
        },
        send: pair.is_some_and(|(b, a)| b.event.text != a.event.text),
        handler: pair.is_some_and(|(b, a)| receiver_text(b) != receiver_text(a)),
        movement: pair
            .is_some_and(|(b, a)| b.link.map(|l| &l.movement) != a.link.map(|l| &l.movement)),
    };
    let message = kind == "message";
    let status = match changes.topology {
        "retained" if message && (changes.send || changes.handler || changes.movement) => {
            "modified"
        }
        "retained" => "unchanged",
        side_only => side_only,
    };
    Some(RuntimeDelta {
        id,
        kind,
        status,
        before: before.map(|r| r.event),
        after: after.map(|r| r.event),
        before_link: before.and_then(|r| r.link),
        after_link: after.and_then(|r| r.link),
        changes: message.then_some(changes),
    })
}

// @topic points-to-execution
/// Source-site families align routes independently of receiver body text. Changing a handler changes
/// evidence attached to the route; it does not remove that channel.
pub fn runtime_deltas(data: &ExecutionData) -> Vec<RuntimeDelta<'_>> {
    let before = route_rows(&data.base);
    let after = route_rows(&data.head);
    let mut keys: Vec<&String> = before
        .keys()
        .chain(after.keys())
        .collect::<IndexSet<_>>()
        .into_iter()
        .collect();
    keys.sort_by(|a, b| js_cmp(a, b)); // .sort()
    let mut deltas = Vec::new();
    for key in keys {
        let old = before.get(key).map_or(&[][..], Vec::as_slice);
        let new = after.get(key).map_or(&[][..], Vec::as_slice);
        let mut matched: Vec<Option<usize>> = vec![None; old.len()];
        let mut used = vec![false; new.len()];
        // Multiset alignment: an inserted send must not turn retained sends into edits merely
        // because a content hash or source offset sorts in a different order.
        for exact_handler in [true, false] {
            for (row, matched) in old.iter().zip(&mut matched) {
                if matched.is_some() {
                    continue;
                }
                let found = new.iter().enumerate().position(|(j, n)| {
                    !used[j]
                        && n.event.text == row.event.text
                        && (!exact_handler
                            || n.receiver.map(|r| &r.text) == row.receiver.map(|r| &r.text))
                });
                if let Some(j) = found {
                    *matched = Some(j);
                    used[j] = true;
                }
            }
        }
        for matched in matched.iter_mut().filter(|m| m.is_none()) {
            if let Some(j) = used.iter().position(|used| !used) {
                *matched = Some(j);
                used[j] = true;
            }
        }
        for (i, (&row, matched)) in old.iter().zip(&matched).enumerate() {
            let pair = matched.map(|j| new[j]);
            deltas.extend(runtime_delta(format!("{key}|{i}"), Some(row), pair));
        }
        let added = new.iter().zip(&used).filter(|&(_, &used)| !used);
        for (ordinal, (&row, _)) in (old.len()..).zip(added) {
            deltas.extend(runtime_delta(format!("{key}|{ordinal}"), None, Some(row)));
        }
    }
    deltas
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn execution_placements_list_only_moved_symbols_in_kind_then_label_order() {
        let at = json!({"file": "a.ts", "line": 1, "endLine": 1, "column": 1});
        let context = |id: &str, kind: &str, label: &str| {
            json!({"id": id, "label": label, "kind": kind, "mode": "m", "entryFile": "a.ts",
                   "entrySource": "configuration", "family": false})
        };
        let procedure = |id: &str, kind: &str| {
            json!({"id": format!("p:{id}"), "symbolId": id, "name": id, "file": "a.ts",
                   "kind": kind, "location": at})
        };
        let side = |reach: &[(&str, &str)]| {
            let reachable: Vec<_> = reach
                .iter()
                .map(|(c, s)| {
                    json!({"id": format!("{c}{s}"), "contextId": c, "procedureId": format!("p:{s}"),
                           "via": "v", "trigger": "t", "location": at})
                })
                .collect();
            json!({"contexts": [context("w", "worker", "b"), context("m", "main", "z"),
                                context("n", "worker", "a")],
                   "procedures": [procedure("moved", "callable"), procedure("kept", "callable"),
                                  procedure("mod", "module")],
                   "reachable": reachable, "bindings": [], "events": [], "messages": [],
                   "gaps": [], "complete": true, "converged": true, "passes": 1})
        };
        let data: ExecutionData = serde_json::from_value(json!({
            "schemaVersion": 1,
            "base": side(&[("w", "moved"), ("w", "kept")]),
            "head": side(&[("n", "moved"), ("m", "moved"), ("w", "kept"), ("m", "mod")]),
        }))
        .unwrap();
        let rows: Vec<_> = changed_placements(&data)
            .into_iter()
            .map(|p| {
                let memberships: Vec<_> = p
                    .memberships
                    .into_iter()
                    .map(|m| format!("{} {}", m.context.id, m.status))
                    .collect();
                (p.symbol_id, memberships.join(", "))
            })
            .collect();
        assert_eq!(
            rows,
            [(
                "moved".to_string(),
                "m added, n added, w removed".to_string()
            )]
        );
    }
}
