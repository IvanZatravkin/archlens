use super::handles::Handles;
use crate::config::{posix_dirname, posix_resolve, strip_virtual_root};
use crate::resolver::{
    CapturedResolutionContext, CapturedWorkspaceResolver, NewResolver, plain_specifier,
};
use archlens_types::ts::{ModuleTarget, ModuleTargetState, NodeId, VIRTUAL_ROOT};
use std::cell::OnceCell;
use std::collections::HashSet;
use std::sync::Arc;
use tsrs_ast::{self as ast, Kind};
use tsrs_compiler::Program;
use tsrs_core::{RESOLUTION_MODE_COMMON_JS, ResolutionMode};
use tsrs_module::Resolver;

pub(super) struct ResolutionState<'a> {
    pub(super) context: &'a Arc<CapturedResolutionContext>,
    /// Resolves the `require` calls the program keeps no resolution for. Made on the first.
    require_resolver: OnceCell<CapturedWorkspaceResolver<'a>>,
}
impl<'a> ResolutionState<'a> {
    pub(super) fn new(context: &'a Arc<CapturedResolutionContext>) -> Self {
        Self {
            context,
            require_resolver: OnceCell::new(),
        }
    }

    pub(super) fn loader_target(&self, file: &str, base: &str, spec: &str) -> Option<ModuleTarget> {
        // A URL ending in a slash names a directory. Any other last segment
        // names the file from which createRequire resolves its arguments.
        let relative = |path: &str| {
            (path.starts_with("./") || path.starts_with("../"))
                && !path.contains(['%', '\\', '?', '#', ':'])
                && !path.chars().any(char::is_control)
                && path.trim() == path
        };
        if !relative(base) || !relative(spec) {
            return None;
        }
        let root = posix_dirname(&posix_resolve(VIRTUAL_ROOT, file));
        let mut dir = posix_resolve(&root, base);
        if !base.ends_with('/') && !base.ends_with("/.") && !base.ends_with("/..") {
            dir = posix_dirname(&dir);
        }
        strip_virtual_root(&dir)?;
        let path = posix_resolve(&dir, spec);
        strip_virtual_root(&path)?;
        if self.context.abs_paths.contains(&path) {
            return Some(self.context.captured_target(&path));
        }
        let missing = self.context.missing_target(spec, &dir);
        if matches!(
            missing.state,
            ModuleTargetState::Internal | ModuleTargetState::Uncaptured
        ) {
            return Some(missing);
        }
        captured_resolution(
            self,
            &self.context.abs_paths,
            spec,
            &dir,
            RESOLUTION_MODE_COMMON_JS,
        )
        .filter(|hit| {
            hit.file.as_deref().is_some_and(|file| {
                ![".d.ts", ".d.mts", ".d.cts"]
                    .iter()
                    .any(|ext| file.ends_with(ext))
            })
        })
    }
}
fn captured_resolution(
    resolution: &ResolutionState<'_>,
    abs_paths: &HashSet<String>,
    spec: &str,
    containing_dir_abs: &str,
    mode: ResolutionMode,
) -> Option<ModuleTarget> {
    let resolver = resolution
        .require_resolver
        .get_or_init(|| resolution.context.new_resolver());
    let (found, _) = resolver
        .resolve_module_name_from_directory(spec, containing_dir_abs, mode)
        .ok()?;
    (found.is_resolved() && abs_paths.contains(found.resolved_file_name))
        .then(|| resolution.context.captured_target(found.resolved_file_name))
}
pub(super) fn resolution_of(
    handles: &Handles,
    resolution: &ResolutionState<'_>,
    program: &Program,
    abs_paths: &HashSet<String>,
    literal: NodeId,
) -> ModuleTarget {
    let n = handles.node(literal);
    if !ast::is_string_literal_like(n) {
        return ModuleTarget {
            state: ModuleTargetState::Dynamic,
            file: None,
            reason: Some("non-literal module specifier".to_string()),
            candidates: None,
        };
    }
    let Some(sf) = ast::get_source_file_of_node(n) else {
        return ModuleTarget {
            state: ModuleTargetState::LocalMissing,
            file: None,
            reason: Some("node has no source file".to_string()),
            candidates: None,
        };
    };
    let spec = n.text();
    if sf.ambient_module_names().contains(&spec) {
        return ModuleTarget {
            state: ModuleTargetState::Unclassified,
            file: None,
            reason: Some("declared ambient module".to_string()),
            candidates: None,
        };
    }
    if let Some(rm) = program.get_resolved_module_from_module_specifier(sf, n)
        && rm.is_resolved()
    {
        if abs_paths.contains(rm.resolved_file_name) {
            return resolution.context.captured_target(rm.resolved_file_name);
        }
        return ModuleTarget {
            state: ModuleTargetState::LocalMissing,
            file: None,
            reason: Some("module is outside the captured sources".to_string()),
            candidates: None,
        };
    }
    let dir = posix_dirname(sf.file_name());
    // The collector has already identified loader calls and relative worker URLs.
    // The program may have no resolution for these sites (including aliased require).
    let loader = n.parent().is_some_and(|parent| {
        parent.kind() == Kind::NewExpression
            || (parent.kind() == Kind::CallExpression
                && parent.as_call_expression().expression.kind() != Kind::ImportKeyword)
    });
    let mode = if loader {
        Some(RESOLUTION_MODE_COMMON_JS)
    } else {
        ast::find_ancestor(n, |a| {
            ast::is_module_declaration(a) && a.name().is_some_and(ast::is_string_literal_like)
        })
        .map(|_| program.get_mode_for_usage_location(sf, n))
    };
    if let Some(hit) =
        mode.and_then(|mode| captured_resolution(resolution, abs_paths, spec, &dir, mode))
    {
        return hit;
    }
    let plain = plain_specifier(spec);
    if plain == spec {
        if let Some(ws_target) = resolution.context.workspace_missing_target(spec) {
            if ws_target.reason.as_deref().is_some_and(|r| {
                r.starts_with("ambiguous workspace") || r.starts_with("conflicting")
            }) {
                let rel = strip_virtual_root(sf.file_name()).map(|s| s.to_string());
                resolution
                    .context
                    .record_limit(rel, ws_target.reason.clone().unwrap_or_default());
            }
            return ws_target;
        }
    } else {
        let lit = resolution.context.missing_target(spec, &dir);
        if matches!(
            lit.state,
            ModuleTargetState::Internal | ModuleTargetState::Uncaptured
        ) {
            return lit;
        }
    }
    resolution.context.missing_target(plain, &dir)
}
