use crate::facts::modules_not_recorded;
use archlens_core::{
    ReviewViewsData, RustEdge, RustEdgeChange, RustGraphSide, RustModule, RustModuleChange,
    RustUseChange, RustUseEdge, rust_edge_key, rust_use_key,
};
use archlens_report_model::doc::ReportFileError;
use archlens_report_model::records::FlowSide;
use indexmap::{IndexMap, IndexSet};

pub(super) const SIDES: [FlowSide; 2] = [FlowSide::Base, FlowSide::Head];
pub(super) const DEP_KINDS: [&str; 3] = ["normal", "dev", "build"];

pub(super) fn keys_of_kind(kind: &str) -> &'static [&'static str] {
    match kind {
        "crates" => &[
            "title", "caption", "testUses", "bands", "crates", "edges", "groups", "modules",
            "uses", "paths",
        ],
        "band" => &["label", "members"],
        "crate" | "module" => &["id", "focus", "caption", "marker"],
        "edge" => &[
            "from", "to", "kind", "platform", "marker", "caption", "evidence",
        ],
        "evidence" => &["at", "file", "line"],
        "group" => &["id", "label", "members"],
        "use" => &["from", "to", "path", "file", "line", "marker", "caption"],
        "path" => &[
            "side", "from", "to", "through", "platform", "features", "caption",
        ],
        _ => &[],
    }
}

pub(super) fn index(side: FlowSide) -> usize {
    match side {
        FlowSide::Base => 0,
        FlowSide::Head => 1,
    }
}

/// The Cargo and Rust module/use facts a crates block is checked and resolved against.
pub(super) struct Cargo<'a> {
    pub(super) data: &'a ReviewViewsData,
    pub(super) sides: [Option<&'a RustGraphSide>; 2],
    pub(super) edges: [IndexMap<String, &'a RustEdge>; 2],
    pub(super) changes: IndexMap<&'a str, &'a RustEdgeChange>,
    pub(super) crates: [IndexSet<&'a str>; 2],
    pub(super) modules: [IndexMap<&'a str, &'a RustModule>; 2],
    pub(super) module_changes: IndexMap<&'a str, &'a RustModuleChange>,
    pub(super) uses: [IndexMap<String, &'a RustUseEdge>; 2],
    pub(super) use_changes: IndexMap<&'a str, &'a RustUseChange>,
}

impl<'a> Cargo<'a> {
    pub(super) fn new(data: &'a ReviewViewsData) -> Result<Self, ReportFileError> {
        let rust = data.rust.as_ref();
        let sides = [
            rust.and_then(|r| r.base.as_ref()),
            rust.and_then(|r| r.head.as_ref()),
        ];
        if sides
            .iter()
            .flatten()
            .any(|s| s.modules.is_none() || s.uses.is_none())
        {
            return Err(modules_not_recorded());
        }
        Ok(Cargo {
            data,
            sides,
            edges: sides.map(|s| {
                s.into_iter()
                    .flat_map(|s| &s.edges)
                    .map(|e| (rust_edge_key(e), e))
                    .collect()
            }),
            changes: rust
                .into_iter()
                .flat_map(|r| &r.changes)
                .map(|c| (c.key.as_str(), c))
                .collect(),
            crates: sides.map(|s| {
                s.into_iter()
                    .flat_map(|s| &s.crates)
                    .map(|c| c.id.as_str())
                    .collect()
            }),
            modules: sides.map(|s| {
                s.into_iter()
                    .flat_map(|s| s.modules.iter().flatten())
                    .map(|m| (m.id.as_str(), m))
                    .collect()
            }),
            module_changes: rust
                .into_iter()
                .flat_map(|r| r.module_changes.iter().flatten())
                .map(|c| (c.id.as_str(), c))
                .collect(),
            uses: sides.map(|s| {
                s.into_iter()
                    .flat_map(|s| s.uses.iter().flatten())
                    .map(|u| (rust_use_key(u), u))
                    .collect()
            }),
            use_changes: rust
                .into_iter()
                .flat_map(|r| r.use_changes.iter().flatten())
                .map(|c| (c.key.as_str(), c))
                .collect(),
        })
    }

    pub(super) fn revision(&self, side: FlowSide) -> String {
        if let Some(graph) = self.sides[index(side)] {
            return graph.revision.clone();
        }
        let meta = match side {
            FlowSide::Base => &self.data.review.base,
            FlowSide::Head => &self.data.review.head,
        };
        meta.revision
            .clone()
            .filter(|r| !r.is_empty())
            .unwrap_or_else(|| "directory".into())
    }

    pub(super) fn side_edges(&self, side: FlowSide) -> &'a [RustEdge] {
        self.sides[index(side)].map_or(&[], |s| &s.edges)
    }

    pub(super) fn side_uses(&self, side: FlowSide) -> &'a [RustUseEdge] {
        self.sides[index(side)]
            .and_then(|s| s.uses.as_deref())
            .unwrap_or_default()
    }

    pub(super) fn all_crates(&self) -> IndexSet<&'a str> {
        self.crates.iter().flatten().copied().collect()
    }

    pub(super) fn presence(&self, id: Option<&str>) -> [bool; 2] {
        [0, 1].map(|i| id.is_some_and(|id| self.crates[i].contains(id)))
    }

    pub(super) fn marker_of(&self, key: &str) -> Option<&'a str> {
        match self.changes.get(key) {
            Some(change) => Some(&change.change),
            None => self
                .edges
                .iter()
                .all(|side| side.contains_key(key))
                .then_some("unchanged"),
        }
    }

    pub(super) fn module_marker_of(&self, id: &str) -> Option<&'a str> {
        match self.module_changes.get(id) {
            Some(change) => Some(&change.change),
            None => self
                .modules
                .iter()
                .all(|side| side.contains_key(id))
                .then_some("unchanged"),
        }
    }

    pub(super) fn use_marker_of(&self, key: &str) -> Option<&'a str> {
        match self.use_changes.get(key) {
            Some(change) => Some(&change.change),
            None => self
                .uses
                .iter()
                .all(|side| side.contains_key(key))
                .then_some("unchanged"),
        }
    }

    pub(super) fn module(&self, id: &str) -> Option<&'a RustModule> {
        self.modules[1]
            .get(id)
            .or_else(|| self.modules[0].get(id))
            .copied()
    }

    /// Test-only code: a `#[cfg(test)]` module (own or inherited, as the engine joins conditions
    /// with ` && `) or a Cargo test target.
    pub(super) fn is_test_use(&self, side: FlowSide, u: &RustUseEdge) -> bool {
        let tests = |cfg: &Option<String>| {
            cfg.iter()
                .any(|c| c.split(" && ").any(|p| p == "cfg(test)"))
        };
        let module = self.modules[index(side)].get(u.from.as_str());
        tests(&u.cfg) || module.is_some_and(|m| tests(&m.cfg) || m.target.starts_with("test:"))
    }
}

pub(super) fn presence_words([base, head]: [bool; 2]) -> &'static str {
    match (base, head) {
        (true, true) => "present at both sides",
        (true, false) => "only at base",
        (false, true) => "only at head",
        (false, false) => "absent at both sides",
    }
}
