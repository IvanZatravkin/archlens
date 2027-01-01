use rustc_hash::{FxHashMap, FxHashSet};

use crate::rust::types::{RustCrateInput, RustCrateUseDependency};

mod edges;
mod prefix;
mod suffix;

pub(crate) use edges::collect_rust_uses;

#[derive(Clone)]
pub(super) enum UseOutcome {
    Local {
        target: usize,
        is_module_target: bool,
        item_name: Option<String>,
    },
    Unverified {
        target: usize,
        module_id: usize,
        name: String,
    },
    External,
    Unresolved(Option<String>),
}

pub(super) struct UseCtx<'a> {
    crate_by_manifest: FxHashMap<&'a str, &'a RustCrateInput>,
    lib_root_by_manifest: FxHashMap<&'a str, usize>,
    root_macros: FxHashMap<usize, FxHashSet<String>>,
    dependencies: &'a [RustCrateUseDependency],
}
