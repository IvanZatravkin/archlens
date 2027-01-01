use std::collections::HashMap;
use std::sync::Arc;

use tsrs_core::{P, ResolutionMode};
use tsrs_module::{
    DefaultResolver, DiagAndArgs, ResolutionData, ResolvedModule, ResolvedProjectReference,
    ResolvedTypeReferenceDirective, Resolver, ResolverOptions, new_resolver as ts_new_resolver,
};

use super::candidates::{as_static_entry, entry_candidates};
use super::context::CapturedResolutionContext;
use super::specifiers::{is_within, package_name_of, plain_specifier};
use crate::config::{posix_dirname, posix_resolve};
use archlens_types::ts::{ModuleTargetState, VIRTUAL_ROOT};

/// Custom `tsrs_module::Resolver` wrapping `DefaultResolver` with workspace package & suffix fallback.
pub(crate) struct CapturedWorkspaceResolver<'h> {
    inner: DefaultResolver<'h>,
    ctx: Arc<CapturedResolutionContext>,
    member_resolvers: HashMap<String, DefaultResolver<'h>>,
}

impl<'h> CapturedWorkspaceResolver<'h> {
    pub(crate) fn new(opts: ResolverOptions<'h>, ctx: Arc<CapturedResolutionContext>) -> Self {
        let mut member_resolvers = HashMap::new();
        for (dir_abs, pkg) in &ctx.workspace_pkgs {
            let member_opts = ResolverOptions {
                host: opts.host,
                compiler_options: P::new(pkg.options.clone()),
                typings_location: opts.typings_location.clone(),
                project_name: opts.project_name.clone(),
                extra_extensions: opts.extra_extensions.clone(),
                mapped_project_sources: opts.mapped_project_sources.clone(),
                content_mapper_file_matcher: opts.content_mapper_file_matcher,
                package_json_cache: opts.package_json_cache,
                shared_module_resolution_cache: None,
            };
            member_resolvers.insert(dir_abs.clone(), ts_new_resolver(member_opts));
        }
        let inner = ts_new_resolver(opts);
        Self {
            inner,
            ctx,
            member_resolvers,
        }
    }

    fn resolve_workspace_member(
        &self,
        module_name: &str,
        importer_dir: &str,
        resolution_mode: ResolutionMode,
    ) -> Option<(P<ResolvedModule>, Vec<DiagAndArgs>)> {
        if module_name.starts_with('.') || module_name.starts_with('/') || module_name.contains('?')
        {
            return None;
        }
        let pkg_name = package_name_of(module_name);
        if self.ctx.membership.ambiguous.contains_key(&pkg_name) {
            return None;
        }
        let root_abs = if module_name.starts_with('#') {
            self.ctx.private_scope(importer_dir)?
        } else {
            let rel = self.ctx.membership.members.get(&pkg_name)?;
            posix_resolve(VIRTUAL_ROOT, rel)
        };
        let pkg = self.ctx.workspace_pkgs.get(&root_abs)?;
        let resolver = self.member_resolvers.get(&root_abs)?;
        let lookup_dir = if module_name.starts_with('#') {
            importer_dir
        } else {
            &pkg.dir_abs
        };

        // Direct lookup in member resolver
        if let Ok((rm, diags)) =
            resolver.resolve_module_name_from_directory(module_name, lookup_dir, resolution_mode)
            && rm.is_resolved()
            && self.ctx.abs_paths.contains(rm.resolved_file_name)
        {
            return Some((as_static_entry(rm), diags));
        }
        if module_name.starts_with('#') || pkg.manifest.get("exports").is_some() {
            return None;
        }
        let subpath = module_name.strip_prefix(&pkg_name).unwrap_or("");
        for entry in entry_candidates(&pkg.dir_abs, pkg, subpath) {
            if !is_within(&pkg.dir_abs, &posix_resolve(&pkg.dir_abs, &entry)) {
                continue;
            }
            if let Ok((rm, diags)) =
                resolver.resolve_module_name_from_directory(&entry, lookup_dir, resolution_mode)
                && rm.is_resolved()
                && self.ctx.abs_paths.contains(rm.resolved_file_name)
            {
                return Some((as_static_entry(rm), diags));
            }
        }
        None
    }

    fn resolve_with_fallback(
        &self,
        module_name: &str,
        containing_dir: &str,
        resolution_mode: ResolutionMode,
        base_res: Result<(P<ResolvedModule>, Vec<DiagAndArgs>), String>,
    ) -> Result<(P<ResolvedModule>, Vec<DiagAndArgs>), String> {
        if let Ok((rm, diags)) = &base_res
            && rm.is_resolved()
            && self.ctx.abs_paths.contains(rm.resolved_file_name)
        {
            return Ok((*rm, diags.clone()));
        }

        let plain = plain_specifier(module_name);
        if plain != module_name {
            let literal = self.ctx.missing_target(module_name, containing_dir);
            if matches!(
                literal.state,
                ModuleTargetState::Internal | ModuleTargetState::Uncaptured
            ) {
                return base_res;
            }
            if let Ok((rm, diags)) = self.inner.resolve_module_name_from_directory(
                plain,
                containing_dir,
                resolution_mode,
            ) && rm.is_resolved()
                && self.ctx.abs_paths.contains(rm.resolved_file_name)
            {
                return Ok((as_static_entry(rm), diags));
            }
            return base_res;
        }

        if let Some(hit) =
            self.resolve_workspace_member(module_name, containing_dir, resolution_mode)
        {
            return Ok(hit);
        }

        // If inner resolved outside captured files, suppress it so compiler treats it as unresolved.
        if let Ok((rm, _)) = &base_res
            && rm.is_resolved()
            && !self.ctx.abs_paths.contains(rm.resolved_file_name)
        {
            return Ok((P::new(ResolvedModule::default()), Vec::new()));
        }
        base_res
    }
}

impl Resolver for CapturedWorkspaceResolver<'_> {
    fn resolve_module_name(
        &self,
        module_name: &str,
        containing_file: &str,
        resolution_mode: ResolutionMode,
        redirected_reference: Option<&dyn ResolvedProjectReference>,
    ) -> Result<(P<ResolvedModule>, Vec<DiagAndArgs>), String> {
        let base_res = self.inner.resolve_module_name(
            module_name,
            containing_file,
            resolution_mode,
            redirected_reference,
        );
        let dir = posix_dirname(containing_file);
        self.resolve_with_fallback(module_name, &dir, resolution_mode, base_res)
    }

    fn resolve_module_name_from_directory(
        &self,
        module_name: &str,
        containing_directory: &str,
        resolution_mode: ResolutionMode,
    ) -> Result<(P<ResolvedModule>, Vec<DiagAndArgs>), String> {
        let base_res = self.inner.resolve_module_name_from_directory(
            module_name,
            containing_directory,
            resolution_mode,
        );
        self.resolve_with_fallback(module_name, containing_directory, resolution_mode, base_res)
    }

    fn resolve_type_reference_directive(
        &self,
        type_reference_directive_name: &str,
        containing_file: &str,
        resolution_mode: ResolutionMode,
        redirected_reference: Option<&dyn ResolvedProjectReference>,
    ) -> (P<ResolvedTypeReferenceDirective>, Vec<DiagAndArgs>) {
        self.inner.resolve_type_reference_directive(
            type_reference_directive_name,
            containing_file,
            resolution_mode,
            redirected_reference,
        )
    }

    fn get_resolution_data(&self) -> P<ResolutionData> {
        self.inner.get_resolution_data()
    }
}

pub(crate) trait NewResolver {
    fn new_resolver(&self) -> CapturedWorkspaceResolver<'_>;
}

impl NewResolver for Arc<CapturedResolutionContext> {
    fn new_resolver(&self) -> CapturedWorkspaceResolver<'_> {
        CapturedWorkspaceResolver::new(self.resolver_options(), Arc::clone(self))
    }
}
