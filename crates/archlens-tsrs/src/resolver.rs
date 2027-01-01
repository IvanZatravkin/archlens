use archlens_types::ts::{ModuleTarget, ModuleTargetState};

mod candidates;
mod context;
mod fallback;
mod inferred;
mod specifiers;
#[cfg(test)]
mod tests;
mod workspace;

pub(crate) use self::context::CapturedResolutionContext;
pub(crate) use self::fallback::{CapturedWorkspaceResolver, NewResolver};
pub(crate) use self::inferred::{inferred_source, workspace_external};
pub use self::specifiers::is_node_builtin;
pub(crate) use self::specifiers::plain_specifier;

const BARE_MODULE_WITHOUT_RESOLUTION_REASON: &str =
    "bare module has no captured resolution or declaration";

// @topic ts-compiler-adapter
/// Whether a missing target is known to be outside the captured package.
pub fn is_outside_package_target(
    target: &ModuleTarget,
    workspace_membership_complete: bool,
) -> bool {
    workspace_membership_complete
        && (target.state == ModuleTargetState::External
            || (target.state == ModuleTargetState::Unclassified
                && target.reason.as_deref() == Some(BARE_MODULE_WITHOUT_RESOLUTION_REASON)))
}
