//! GPU frame passes and accesses, kept as raw observations from each capture.

mod checks;
mod passes;

pub(super) use passes::SOURCE;

use archlens_types::graph::attach::{Family, JoinKey};

use super::Needs;

const PASS: Family = Family {
    provider: "gpu-frame",
    kind: "gpu-frame-pass",
    key: JoinKey::File,
    link_roles: &[],
};

const ACCESS: Family = Family {
    provider: "gpu-frame",
    kind: "gpu-frame-access",
    key: JoinKey::File,
    link_roles: &[],
};

pub(super) const NEEDS: Needs = Needs {
    history: false,
    changes: false,
    measurements: true,
    code: false,
    on_request: true,
};
