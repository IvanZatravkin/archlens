use std::collections::{HashMap, HashSet};

use crate::diagram::model::{
    ArrowCheck, LinksFile, MermaidBlock, OmittedLink, OppositeLink, ResolvedBox,
};
use crate::js::locale_compare;

use super::assignment::{Assignment, Pairs, between};
use super::copies::{Link, TYPE_KINDS, backing, count, site};

pub(super) fn check_arrows(
    assignment: &Assignment,
    links: &LinksFile,
    mermaid: &MermaidBlock,
    boxes: &[ResolvedBox],
    pairs: &Pairs,
) -> Vec<ArrowCheck> {
    let kind_of: HashMap<&str, &str> = boxes
        .iter()
        .map(|b| (b.id.as_str(), b.kind.as_str()))
        .collect();
    mermaid
        .arrows
        .iter()
        .map(|a| {
            let claim = links
                .arrows
                .iter()
                .find(|c| c.from == a.from && c.to == a.to);
            let kind = claim.map_or("uses", |c| c.kind.as_str());
            let mut check = ArrowCheck {
                count: count(&[]),
                from: a.from.clone(),
                to: a.to.clone(),
                label: a.label.clone(),
                line: a.line,
                kind: kind.to_string(),
                stated: claim.is_some(),
                purpose: claim.and_then(|c| c.purpose.clone()),
                status: "not-checkable".to_string(),
                code_direction: None,
                opposite: None,
                reason: None,
            };
            let blocked =
                [&a.from, &a.to]
                    .into_iter()
                    .find_map(|id| match kind_of.get(id.as_str()) {
                        Some(&"concept") => Some(format!("{id} is a concept box")),
                        Some(&"unlinked") => Some(format!("{id} has no links")),
                        _ => None,
                    });
            if blocked.is_some() {
                check.reason = blocked;
                return check;
            }
            if kind == "purpose" {
                check.reason = Some("free-text purpose".to_string());
                return check;
            }
            if kind == "message" {
                check_message(assignment, a.from.as_str(), a.to.as_str(), &mut check);
                return check;
            }
            let forward = between(pairs, &a.from, &a.to);
            let reverse = between(pairs, &a.to, &a.from);
            if kind == "extends" {
                let heritage = |l: &&&Link| l.edge().kind == "heritage";
                let drawn: Vec<&Link> = forward.iter().filter(heritage).copied().collect();
                let direction = if drawn.is_empty() { "reverse" } else { "drawn" };
                let mut found = drawn;
                found.extend(reverse.iter().filter(heritage).copied());
                if !found.is_empty() {
                    check.count = count(&found);
                    check.status = "backed".to_string();
                    check.code_direction = Some(direction.to_string());
                    return check;
                }
            } else {
                let matched: Vec<&Link> = forward
                    .iter()
                    .filter(|l| backing(kind).contains(&l.edge().kind.as_str()))
                    .copied()
                    .collect();
                if !matched.is_empty() {
                    check.count = count(&matched);
                    check.status = "backed".to_string();
                    return check;
                }
            }
            let mut notes = Vec::new();
            if !reverse.is_empty() {
                notes.push("drawn against the dependency".to_string());
            }
            if !forward.is_empty() {
                notes.push(format!(
                    "{} edges of other kinds ({})",
                    forward.len(),
                    count(&forward).kinds.join(", ")
                ));
            }
            check.status = "no-edge".to_string();
            check.opposite = Some(OppositeLink {
                edges: reverse.len() as u64,
                kinds: count(&reverse).kinds,
            });
            check.reason = (!notes.is_empty()).then(|| notes.join("; "));
            check
        })
        .collect()
}

/// A `message` arrow is backed by a worker or port route the execution analysis found.
fn check_message(assignment: &Assignment, from: &str, to: &str, check: &mut ArrowCheck) {
    let ctx = assignment.context();
    let Some(execution) = ctx.execution().filter(|e| !e.contexts.is_empty()) else {
        check.reason = Some("execution analysis found no contexts".to_string());
        return;
    };
    let events: HashMap<&str, _> = execution
        .events
        .iter()
        .map(|e| (e.id.as_str(), e))
        .collect();
    // A send must be in production code itself; a receive may be in a copy of production code.
    let at = |event: &str, require_production: bool| -> Option<String> {
        let location = &events.get(event)?.location;
        let resolved = ctx
            .copy_source(location.file.as_str())
            .unwrap_or(&location.file);
        let checked = if require_production {
            location.file.as_str()
        } else {
            resolved
        };
        if !ctx.is_production(checked) {
            return None;
        }
        assignment.box_at(location, resolved)
    };
    let routes: Vec<_> = execution
        .messages
        .iter()
        .filter(|m| {
            at(&m.send_id, true).as_deref() == Some(from)
                && at(&m.receive_id, false).as_deref() == Some(to)
        })
        .collect();
    if routes.is_empty() {
        check.reason = Some(
            "no worker or port route found; custom channels are not reconstructed".to_string(),
        );
        return;
    }
    check.status = "backed".to_string();
    check.count.edges = routes.len() as u64;
    check.count.sites = routes.len() as u64;
    check.count.samples = routes
        .iter()
        .take(3)
        .filter_map(|m| events.get(m.send_id.as_str()))
        .map(|e| site(&e.location))
        .collect();
}

/// Whether the drawn arrows lead from `start` to `goal`.
fn reaches<'a>(children: &HashMap<&'a str, Vec<&'a str>>, start: &'a str, goal: &str) -> bool {
    let mut seen = HashSet::from([start]);
    let mut queue = vec![start];
    let mut i = 0;
    while i < queue.len() {
        for &next in children.get(queue[i]).into_iter().flatten() {
            if next == goal {
                return true;
            }
            if seen.insert(next) {
                queue.push(next);
            }
        }
        i += 1;
    }
    false
}

/// Box pairs the code links and the diagram does not draw.
pub(super) fn omitted_links(
    mermaid: &MermaidBlock,
    links: &LinksFile,
    pairs: &Pairs,
) -> Vec<OmittedLink> {
    let mut pictured = HashSet::new();
    let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
    for a in &mermaid.arrows {
        pictured.insert((a.from.as_str(), a.to.as_str()));
        let claim = links
            .arrows
            .iter()
            .find(|c| c.from == a.from && c.to == a.to);
        if claim.is_some_and(|c| c.kind == "extends") {
            pictured.insert((a.to.as_str(), a.from.as_str()));
        }
        children.entry(&a.from).or_default().push(&a.to);
    }
    let mut omitted: Vec<OmittedLink> = pairs
        .iter()
        .filter(|((from, to), _)| !pictured.contains(&(from.as_str(), to.as_str())))
        .map(|((from, to), list)| {
            let type_only = list
                .iter()
                .all(|l| TYPE_KINDS.contains(&l.edge().kind.as_str()));
            let child_to_parent = reaches(&children, to, from);
            OmittedLink {
                count: count(&list.iter().collect::<Vec<_>>()),
                from: from.clone(),
                to: to.clone(),
                type_only,
                child_to_parent,
                folded: type_only && child_to_parent,
            }
        })
        .collect();
    omitted.sort_by(|a, b| {
        b.count
            .edges
            .cmp(&a.count.edges)
            .then_with(|| locale_compare(&a.from, &b.from)) // localeCompare
            .then_with(|| locale_compare(&a.to, &b.to))
    });
    omitted
}
