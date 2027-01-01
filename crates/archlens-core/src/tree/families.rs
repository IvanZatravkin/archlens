//! Ordered record families and their typed model containers.

use indexmap::IndexMap;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::model::ReviewViewsData;

use super::StoredRecord;

pub(super) fn at_mut<'a>(mut val: &'a mut Value, path: &[&str]) -> Option<&'a mut Value> {
    for &k in path {
        val = val.as_object_mut()?.get_mut(k)?;
    }
    Some(val)
}

// @topic review-tree-partitioning
pub struct FamilySpec {
    pub f: &'static str,
    pub path: &'static [&'static str],
    pub keyed: bool,
    pub sided: bool,
}

pub const FAMILIES: &[FamilySpec] = &[
    FamilySpec {
        f: "node",
        path: &["review", "nodes"],
        keyed: false,
        sided: false,
    },
    FamilySpec {
        f: "edge",
        path: &["review", "edges"],
        keyed: false,
        sided: false,
    },
    FamilySpec {
        f: "fileDelta",
        path: &["review", "files"],
        keyed: false,
        sided: false,
    },
    FamilySpec {
        f: "finding",
        path: &["review", "findings"],
        keyed: false,
        sided: false,
    },
    FamilySpec {
        f: "unknown",
        path: &["review", "unknowns", "$"],
        keyed: false,
        sided: true,
    },
    FamilySpec {
        f: "source",
        path: &["review", "sources", "$"],
        keyed: true,
        sided: true,
    },
    FamilySpec {
        f: "inventory",
        path: &["review", "$", "inventory"],
        keyed: false,
        sided: true,
    },
    FamilySpec {
        f: "diagnostic",
        path: &["review", "$", "diagnostics"],
        keyed: false,
        sided: true,
    },
    FamilySpec {
        f: "decisionFunction",
        path: &["decisions", "$", "functions"],
        keyed: true,
        sided: true,
    },
    FamilySpec {
        f: "decisionCall",
        path: &["decisions", "$", "calls"],
        keyed: false,
        sided: true,
    },
    FamilySpec {
        f: "execution.contexts",
        path: &["execution", "$", "contexts"],
        keyed: false,
        sided: true,
    },
    FamilySpec {
        f: "execution.procedures",
        path: &["execution", "$", "procedures"],
        keyed: false,
        sided: true,
    },
    FamilySpec {
        f: "execution.reachable",
        path: &["execution", "$", "reachable"],
        keyed: false,
        sided: true,
    },
    FamilySpec {
        f: "execution.bindings",
        path: &["execution", "$", "bindings"],
        keyed: false,
        sided: true,
    },
    FamilySpec {
        f: "execution.events",
        path: &["execution", "$", "events"],
        keyed: false,
        sided: true,
    },
    FamilySpec {
        f: "execution.messages",
        path: &["execution", "$", "messages"],
        keyed: false,
        sided: true,
    },
    FamilySpec {
        f: "execution.gaps",
        path: &["execution", "$", "gaps"],
        keyed: false,
        sided: true,
    },
    FamilySpec {
        f: "rust.crate",
        path: &["rust", "$", "crates"],
        keyed: false,
        sided: true,
    },
    FamilySpec {
        f: "rust.edge",
        path: &["rust", "$", "edges"],
        keyed: false,
        sided: true,
    },
    FamilySpec {
        f: "rust.module",
        path: &["rust", "$", "modules"],
        keyed: false,
        sided: true,
    },
    FamilySpec {
        f: "rust.use",
        path: &["rust", "$", "uses"],
        keyed: false,
        sided: true,
    },
    FamilySpec {
        f: "artifact",
        path: &["artifacts"],
        keyed: false,
        sided: false,
    },
];

// @topic review-tree-partitioning
/// The position of a record's container in the order `partitionReview` visits them.
pub fn container_rank(family: &str, side: Option<&str>) -> Option<usize> {
    let at = FAMILIES.iter().position(|spec| spec.f == family)?;
    Some(2 * at + usize::from(side == Some("head")))
}

pub(super) fn family_by_name(family: &str) -> Option<&'static FamilySpec> {
    FAMILIES.iter().find(|spec| spec.f == family)
}

/// The family a record belongs to, if it names one with the side that family takes.
pub(super) fn family_of(record: &StoredRecord) -> Option<&'static FamilySpec> {
    FAMILIES.iter().find(|fam| {
        fam.f == record.f
            && if fam.sided {
                matches!(record.s.as_deref(), Some("base" | "head"))
            } else {
                record.s.is_none()
            }
    })
}

/// A list or keyed container of the model that records fill.
trait Container {
    type Item: DeserializeOwned + 'static;
    fn put(&mut self, key: Option<String>, item: Self::Item);
}

impl<T: DeserializeOwned + 'static> Container for Vec<T> {
    type Item = T;
    fn put(&mut self, _: Option<String>, item: T) {
        self.push(item);
    }
}

impl<T: DeserializeOwned + 'static> Container for IndexMap<String, T> {
    type Item = T;
    fn put(&mut self, key: Option<String>, item: T) {
        self.insert(key.unwrap_or_default(), item);
    }
}

/// The records of one family and side, already as the model holds them.
pub(super) trait Rows {
    fn add(&mut self, index: usize, key: Option<String>, value: Value) -> bool;
    fn place(self: Box<Self>, data: &mut ReviewViewsData) -> bool;
}

type Target<C> = fn(&mut ReviewViewsData, bool) -> Option<&mut C>;

struct FamilyRows<C: Container> {
    head: bool,
    target: Target<C>,
    rows: Vec<(usize, Option<String>, C::Item)>,
}

impl<C: Container> Rows for FamilyRows<C> {
    fn add(&mut self, index: usize, key: Option<String>, value: Value) -> bool {
        C::Item::deserialize(value)
            .map(|item| self.rows.push((index, key, item)))
            .is_ok()
    }

    fn place(mut self: Box<Self>, data: &mut ReviewViewsData) -> bool {
        let Some(target) = (self.target)(data, self.head) else {
            return false;
        };
        self.rows.sort_unstable_by_key(|row| row.0);
        for (expected, (index, key, item)) in self.rows.into_iter().enumerate() {
            if index != expected {
                return false;
            }
            target.put(key, item);
        }
        true
    }
}

fn family_rows<C: Container + 'static>(head: bool, target: Target<C>) -> Option<Box<dyn Rows>> {
    Some(Box::new(FamilyRows {
        head,
        target,
        rows: Vec::new(),
    }))
}

/// The empty rows of a family; `None` for a family the model has no typed place for.
pub(super) fn rows_of(family: &str, head: bool) -> Option<Box<dyn Rows>> {
    macro_rules! side {
        ($both:expr, $head:ident) => {
            if $head {
                &mut $both.head
            } else {
                &mut $both.base
            }
        };
    }
    macro_rules! decisions {
        ($field:ident) => {
            family_rows(head, |d, head| {
                let both = d.decisions.as_mut()?;
                Some(&mut side!(both, head).$field)
            })
        };
    }
    macro_rules! execution {
        ($field:ident) => {
            family_rows(head, |d, head| {
                let both = d.execution.as_mut()?;
                Some(&mut side!(both, head).$field)
            })
        };
    }
    macro_rules! rust {
        ($side:ident => $container:expr) => {
            family_rows(head, |d, head| {
                let both = d.rust.as_mut()?;
                let $side = side!(both, head).as_mut()?;
                $container
            })
        };
    }
    match family {
        "node" => family_rows(head, |d, _| Some(&mut d.review.nodes)),
        "edge" => family_rows(head, |d, _| Some(&mut d.review.edges)),
        "fileDelta" => family_rows(head, |d, _| Some(&mut d.review.files)),
        "finding" => family_rows(head, |d, _| Some(&mut d.review.findings)),
        "unknown" => family_rows(head, |d, head| Some(side!(d.review.unknowns, head))),
        "source" => family_rows(head, |d, head| Some(side!(d.review.sources, head))),
        "inventory" => family_rows(head, |d, head| Some(&mut side!(d.review, head).inventory)),
        "diagnostic" => family_rows(head, |d, head| Some(&mut side!(d.review, head).diagnostics)),
        "decisionFunction" => decisions!(functions),
        "decisionCall" => decisions!(calls),
        "execution.contexts" => execution!(contexts),
        "execution.procedures" => execution!(procedures),
        "execution.reachable" => execution!(reachable),
        "execution.bindings" => execution!(bindings),
        "execution.events" => execution!(events),
        "execution.messages" => execution!(messages),
        "execution.gaps" => execution!(gaps),
        "rust.crate" => rust!(side => Some(&mut side.crates)),
        "rust.edge" => rust!(side => Some(&mut side.edges)),
        "rust.module" => rust!(side => side.modules.as_mut()),
        "rust.use" => rust!(side => side.uses.as_mut()),
        "artifact" => family_rows(head, |d, _| Some(&mut d.artifacts)),
        _ => None,
    }
}
