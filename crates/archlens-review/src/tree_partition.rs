//! The typed half of `partitionReview` (`src/review/tree.ts`): the records of each folder borrow
//! their items, and the repository-level data is the review itself with its containers lent out.

use std::collections::HashMap;
use std::mem::swap;

use indexmap::IndexMap;
use serde::Serialize;

use archlens_core::js::object_entries;
use archlens_core::model::*;
use archlens_core::tree::{FAMILIES, FamilySpec, folder_of};
use archlens_core::workspace::model::HistoryData;

macro_rules! items {
    ($($variant:ident($type:ty)),* $(,)?) => {
        /// The `v` of a record: one item of the review.
        #[derive(Clone, Copy, Serialize)]
        #[serde(untagged)]
        pub enum Item<'a> {
            $($variant(&'a $type),)*
        }
        $(impl<'a> From<&'a $type> for Item<'a> {
            fn from(item: &'a $type) -> Self {
                Self::$variant(item)
            }
        })*
    };
}

items!(
    Node(NodeDelta),
    Edge(EdgeDelta),
    File(FileDelta),
    Finding(Finding),
    Unknown(Unknown),
    Text(String),
    Function(FlowFunction),
    Call(CallBinding),
    Context(ExecutionContext),
    Procedure(ExecutionProcedure),
    Reachable(Reachability),
    Binding(ExecutionBinding),
    Event(RuntimeEvent),
    Message(MessageLink),
    Gap(ExecutionGap),
    Crate(RustCrate),
    RustEdge(RustEdge),
    Module(RustModule),
    Use(RustUseEdge),
    Artifact(Artifact),
);

// @topic review-tree-partitioning
/// One line of `items.ndjson`, serialized with its fields in this order.
#[derive(Clone, Copy, Serialize)]
pub struct Record<'a> {
    pub f: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub s: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub k: Option<&'a str>,
    /// Position in the original list or key order.
    pub i: usize,
    pub v: Item<'a>,
}

// @topic review-tree-partitioning
/// The records of each folder in the order `partitionReview` first meets it: `""`, the root, is first
/// and always present.
pub fn partition_records(data: &ReviewViewsData) -> IndexMap<String, Vec<Record<'_>>> {
    let review = &data.review;
    let nodes: HashMap<&str, &str> = review
        .nodes
        .iter()
        .map(|n| {
            let file = n.after.as_ref().or(n.before.as_ref()).unwrap_or(&n.node);
            (n.node.id.as_str(), file.file.as_str())
        })
        .collect();
    let sides = data.execution.as_ref().map(|e| [&e.base, &e.head]);
    let procedures: Vec<HashMap<&str, &str>> = sides
        .iter()
        .flatten()
        .map(|side| {
            let pairs = side.procedures.iter();
            pairs.map(|p| (p.id.as_str(), p.file.as_str())).collect()
        })
        .collect();
    let events: Vec<HashMap<&str, &str>> = sides
        .iter()
        .flatten()
        .map(|side| {
            let pairs = side.events.iter();
            pairs
                .map(|e| (e.id.as_str(), e.location.file.as_str()))
                .collect()
        })
        .collect();

    let mut folders: IndexMap<String, Vec<Record<'_>>> = IndexMap::new();
    folders.insert(String::new(), Vec::new());
    for family in FAMILIES {
        let sides: &[Option<FlowSide>] = if family.sided {
            &[Some(FlowSide::Base), Some(FlowSide::Head)]
        } else {
            &[None]
        };
        for &side in sides {
            partition_family_side(
                family,
                side,
                data,
                &nodes,
                &procedures,
                &events,
                &mut folders,
            );
        }
    }
    folders
}

fn partition_family_side<'a>(
    family: &FamilySpec,
    side: Option<FlowSide>,
    data: &'a ReviewViewsData,
    nodes: &HashMap<&str, &str>,
    procedures: &[HashMap<&str, &str>],
    events: &[HashMap<&str, &str>],
    folders: &mut IndexMap<String, Vec<Record<'a>>>,
) {
    let head = side != Some(FlowSide::Base);
    let at = usize::from(head);
    let review = &data.review;
    let mut put = |k, i, file: Option<&str>, v| {
        let record = Record {
            f: family.f,
            s: side.map(FlowSide::as_str),
            k,
            i,
            v,
        };
        folders.entry(folder_of(file)).or_default().push(record);
    };
    macro_rules! list {
        ($list:expr, |$item:ident| $file:expr) => {
            for (i, $item) in $list.into_iter().flatten().enumerate() {
                put(None, i, $file, Item::from($item));
            }
        };
    }
    // `Object.entries` order, which puts keys such as `2` first.
    macro_rules! keyed {
        ($map:expr, |$key:ident, $item:ident| $file:expr) => {
            if let Some(map) = $map {
                for (i, ($key, $item)) in object_entries(map).into_iter().enumerate() {
                    put(Some($key.as_str()), i, $file, Item::from($item));
                }
            }
        };
    }
    let meta = if head { &review.head } else { &review.base };
    let unknowns = &review.unknowns;
    let sources = &review.sources;
    let decisions = data
        .decisions
        .as_ref()
        .map(|d| if head { &d.head } else { &d.base });
    let execution = data
        .execution
        .as_ref()
        .map(|e| if head { &e.head } else { &e.base });
    let rust = data.rust.as_ref().and_then(|r| {
        if head {
            r.head.as_ref()
        } else {
            r.base.as_ref()
        }
    });
    match family.f {
        "node" => list!(Some(&review.nodes), |n| {
            nodes.get(n.node.id.as_str()).copied()
        }),
        "edge" => list!(Some(&review.edges), |e| {
            nodes.get(e.edge.source.as_str()).copied()
        }),
        "fileDelta" => list!(Some(&review.files), |d| Some(&d.path)),
        "finding" => list!(Some(&review.findings), |x| {
            x.evidence.first().map(|e| e.file.as_str())
        }),
        "unknown" => list!(
            Some(if head { &unknowns.head } else { &unknowns.base }),
            |u| Some(&u.file)
        ),
        "source" => keyed!(
            Some(if head { &sources.head } else { &sources.base }),
            |key, text| Some(key)
        ),
        "inventory" => list!(Some(&meta.inventory), |p| Some(p)),
        "diagnostic" => list!(Some(&meta.diagnostics), |_d| None),
        "decisionFunction" => keyed!(decisions.map(|d| &d.functions), |_key, f| {
            Some(&f.location.file)
        }),
        "decisionCall" => list!(decisions.map(|d| &d.calls), |c| Some(&c.location.file)),
        "execution.contexts" => {
            list!(execution.map(|e| &e.contexts), |c| Some(&c.entry_file))
        }
        "execution.procedures" => {
            list!(execution.map(|e| &e.procedures), |p| Some(&p.file))
        }
        "execution.reachable" => list!(execution.map(|e| &e.reachable), |r| {
            let file = procedures
                .get(at)
                .and_then(|m| m.get(r.procedure_id.as_str()));
            file.copied()
        }),
        "execution.bindings" => {
            list!(execution.map(|e| &e.bindings), |b| Some(&b.location.file))
        }
        "execution.events" => {
            list!(execution.map(|e| &e.events), |e| Some(&e.location.file))
        }
        "execution.messages" => list!(execution.map(|e| &e.messages), |m| {
            let file = events.get(at).and_then(|f| f.get(m.send_id.as_str()));
            file.copied()
        }),
        "execution.gaps" => list!(execution.map(|e| &e.gaps), |g| {
            g.location.as_ref().map(|l| l.file.as_str())
        }),
        "rust.crate" => list!(rust.map(|r| &r.crates), |c| Some(&c.manifest)),
        "rust.edge" => list!(rust.map(|r| &r.edges), |e| Some(&e.anchor.file)),
        "rust.module" => list!(rust.and_then(|r| r.modules.as_ref()), |m| Some(&m.file)),
        "rust.use" => list!(rust.and_then(|r| r.uses.as_ref()), |u| Some(&u.anchor.file)),
        "artifact" => list!(Some(&data.artifacts), |a| Some(&a.path)),
        other => unreachable!("review family {other} has no items"),
    }
}

#[derive(Default)]
struct SideLists {
    inventory: Vec<String>,
    diagnostics: Vec<String>,
    flows: FlowSnapshot,
    contexts: Vec<ExecutionContext>,
    procedures: Vec<ExecutionProcedure>,
    reachable: Vec<Reachability>,
    bindings: Vec<ExecutionBinding>,
    events: Vec<RuntimeEvent>,
    messages: Vec<MessageLink>,
    gaps: Vec<ExecutionGap>,
    crates: Vec<RustCrate>,
    rust_edges: Vec<RustEdge>,
    modules: Vec<RustModule>,
    uses: Vec<RustUseEdge>,
}

#[derive(Default)]
struct Lent {
    history: Option<HistoryData>,
    nodes: Vec<NodeDelta>,
    edges: Vec<EdgeDelta>,
    files: Vec<FileDelta>,
    findings: Vec<Finding>,
    unknowns: ReviewUnknowns,
    sources: ReviewSources,
    artifacts: Vec<Artifact>,
    base: SideLists,
    head: SideLists,
}

/// Exchanges every partitioned container and the history; a second call puts them back.
fn exchange(data: &mut ReviewViewsData, lent: &mut Lent) {
    let review = &mut data.review;
    swap(&mut data.history, &mut lent.history);
    swap(&mut review.nodes, &mut lent.nodes);
    swap(&mut review.edges, &mut lent.edges);
    swap(&mut review.files, &mut lent.files);
    swap(&mut review.findings, &mut lent.findings);
    swap(&mut review.unknowns, &mut lent.unknowns);
    swap(&mut review.sources, &mut lent.sources);
    swap(&mut data.artifacts, &mut lent.artifacts);
    for (head, lists) in [(false, &mut lent.base), (true, &mut lent.head)] {
        let meta = if head {
            &mut review.head
        } else {
            &mut review.base
        };
        swap(&mut meta.inventory, &mut lists.inventory);
        swap(&mut meta.diagnostics, &mut lists.diagnostics);
        if let Some(d) = &mut data.decisions {
            swap(
                if head { &mut d.head } else { &mut d.base },
                &mut lists.flows,
            );
        }
        if let Some(e) = &mut data.execution {
            let side = if head { &mut e.head } else { &mut e.base };
            swap(&mut side.contexts, &mut lists.contexts);
            swap(&mut side.procedures, &mut lists.procedures);
            swap(&mut side.reachable, &mut lists.reachable);
            swap(&mut side.bindings, &mut lists.bindings);
            swap(&mut side.events, &mut lists.events);
            swap(&mut side.messages, &mut lists.messages);
            swap(&mut side.gaps, &mut lists.gaps);
        }
        let rust = data.rust.as_mut().and_then(|r| {
            if head {
                r.head.as_mut()
            } else {
                r.base.as_mut()
            }
        });
        if let Some(side) = rust {
            swap(&mut side.crates, &mut lists.crates);
            swap(&mut side.edges, &mut lists.rust_edges);
            // An absent list stays absent; a present one stays as `[]`.
            if let Some(modules) = &mut side.modules {
                swap(modules, &mut lists.modules);
            }
            if let Some(uses) = &mut side.uses {
                swap(uses, &mut lists.uses);
            }
        }
    }
}

// @topic review-tree-partitioning
/// Gives `read` the repository-level data: the review with every partitioned container empty and no
/// history. Nothing is copied, and the review is whole again on return.
pub fn with_repository<R>(
    data: &mut ReviewViewsData,
    read: impl FnOnce(&ReviewViewsData) -> R,
) -> R {
    let mut lent = Lent::default();
    exchange(data, &mut lent);
    let result = read(data);
    exchange(data, &mut lent);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The order is the one `[...partitionReview(data).folders.keys()]` gives for this review.
    #[test]
    fn folders_come_in_the_order_typescript_first_meets_them() {
        let case: serde_json::Value = serde_json::from_str(include_str!(
            "../../archlens-store/src/review_writer_case.json"
        ))
        .unwrap();
        let data: ReviewViewsData = serde_json::from_value(case["data"].clone()).unwrap();
        let folders: Vec<String> = partition_records(&data).into_keys().collect();
        assert_eq!(
            folders,
            [
                "",
                "after",
                "was",
                "files",
                "Ａ",
                "𐀀",
                "a-b",
                "a/b",
                "old",
                "deep/er/est",
                "fn",
                "call",
                "entry",
                "run",
                "bind",
                "send",
                "gap",
                "crates/c",
                "crates/d",
                "crates/c/src",
                "docs"
            ]
        );
    }
}
