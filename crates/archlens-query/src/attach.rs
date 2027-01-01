#[cfg(test)]
use archlens_types::graph::attach::{Family, JoinKey};
use serde::Serialize;

#[cfg(test)]
const fn by_entity(kind: &'static str, provider: &'static str) -> Family {
    Family {
        kind,
        provider,
        key: JoinKey::EntityId,
        link_roles: &[],
    }
}

#[cfg(test)]
const GIT_HISTORY: Family = Family {
    kind: "git-history-by-file",
    provider: "git-history",
    key: JoinKey::File,
    link_roles: &[],
};

#[cfg(test)]
pub(crate) const TEST_FAMILIES: [Family; 4] = [
    GIT_HISTORY,
    by_entity("cpu-profile-by-function", "cpu-profile"),
    by_entity("istanbul-by-function", "istanbul-coverage"),
    by_entity("changed-function", "changed-functions"),
];

// @topic query-engine-evaluation
/// The items one step could not read a value for, so that a viewer can mark them without
/// reading prose. The matching limit states only their number.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Unmeasured {
    /// 1-based.
    pub step: usize,
    pub provider: String,
    /// The family of an `attach`; none for a value a filter or ranking did not find.
    pub family: Option<String>,
    /// The attach name (`cpu`) or the compared attribute (`test.hits`).
    pub name: String,
    pub ids: Vec<String>,
}

#[cfg(test)]
mod tests;
