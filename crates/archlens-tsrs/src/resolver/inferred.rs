use super::CapturedResolutionContext;
use super::candidates::{candidate_files, mapped_paths};
use super::specifiers::{is_within, package_name_of, plain_specifier};
use crate::config::{Projects, posix_dirname, posix_resolve, strip_virtual_root};
use archlens_types::ts::VIRTUAL_ROOT;

fn unmapped(ctx: &CapturedResolutionContext, projects: &Projects, file: &str, spec: &str) -> bool {
    ctx.workspace_errors().is_empty()
        && ctx.base_url.is_none()
        && ctx.options.type_roots.is_none()
        && mapped_paths(&ctx.options, spec).is_none()
        && projects.owners.get(file).is_some_and(|owners| {
            owners.iter().all(|o| {
                o.base_url.is_empty() && o.type_roots.is_none() && mapped_paths(o, spec).is_none()
            })
        })
}

// A workspace dependency can be hoisted. This proves only the graph boundary.
pub(crate) fn workspace_external(
    ctx: &CapturedResolutionContext,
    projects: &Projects,
    file: &str,
    spec: &str,
    erased: bool,
) -> Option<bool> {
    let package = package_name_of(spec);
    (ctx.member_deps.contains(&package) || (erased && ctx.locked_types.contains(spec))).then(|| {
        !spec.contains([':', '?', '#', '\\', '%'])
            && !spec.split('/').any(|part| matches!(part, "" | "." | ".."))
            && !ctx
                .membership
                .redirects
                .iter()
                .any(|selector| selector.contains(&package) || selector.ends_with('*'))
            && unmapped(ctx, projects, file, spec)
    })
}

// An exact export, with no choice between differently built entries.
fn export_output(ctx: &CapturedResolutionContext, spec: &str, resolved: bool) -> Option<String> {
    let name = package_name_of(spec);
    let dir = posix_resolve(VIRTUAL_ROOT, ctx.membership.members.get(&name)?);
    let exports = ctx.workspace_pkgs.get(&dir)?.manifest.get("exports")?;
    let key = format!(".{}", spec.strip_prefix(&name)?);
    let entry = exports
        .get(&key)
        .or_else(|| (key == ".").then_some(exports))?;
    let path = if let Some(conditions) = entry.as_object() {
        // Without a compiler hit the export must work in either loading mode.
        if !resolved && !conditions.contains_key("default") && !conditions.contains_key("require") {
            return None;
        }
        let js = conditions
            .get("default")
            .or_else(|| conditions.get("import"))?
            .as_str()?;
        for (condition, value) in conditions {
            let other = value.as_str()?;
            if other != js
                && !(condition == "types"
                    && other
                        .strip_suffix(".d.ts")
                        .is_some_and(|stem| js.strip_suffix(".js") == Some(stem)))
            {
                return None;
            }
        }
        js
    } else {
        entry.as_str()?
    };
    if !path.starts_with("./")
        || path.contains(['*', '%', '?', '#', '\\'])
        || path[2..]
            .split('/')
            .any(|s| matches!(s, "" | "." | ".." | "node_modules"))
    {
        return None;
    }
    Some(posix_resolve(&dir, path))
}

fn has_candidate(ctx: &CapturedResolutionContext, projects: &Projects, output: &str) -> bool {
    if projects
        .uncertain_outputs
        .iter()
        .any(|dir| output.starts_with(dir))
    {
        return true;
    }
    let mut candidates = candidate_files(output);
    let alternate = match output.rsplit_once('.') {
        Some((_, "mjs")) => ".d.mts",
        Some((_, "cjs")) => ".d.cts",
        Some((_, "js")) => ".jsx",
        _ => ".js",
    };
    candidates.push(tsrs_core::tspath::change_extension(output, alternate));
    candidates.iter().any(|path| {
        ctx.abs_paths.contains(path)
            || strip_virtual_root(path).is_some_and(|rel| ctx.omitted_files.contains(rel))
    })
}

fn wrapper_sheet(
    ctx: &CapturedResolutionContext,
    projects: &Projects,
    file: &str,
    output: &str,
) -> Option<String> {
    let sheet = output.strip_suffix(".js")?;
    if !ctx.abs_paths.contains(sheet) {
        return None;
    }
    // rootDirs overlays generated wrappers on their source tree.
    let mut supported = false;
    for owner in projects.owners.get(file)? {
        let Some(roots) = &owner.root_dirs else {
            continue;
        };
        if roots.len() != 2
            || !roots.contains(&owner.root_dir)
            || !roots.contains(&owner.out_dir)
            || !is_within(&owner.root_dir, sheet)
            || is_within(&owner.out_dir, sheet)
        {
            return None;
        }
        let suffix = output
            .strip_prefix(owner.root_dir.trim_end_matches('/'))?
            .strip_prefix('/')?;
        let generated = posix_resolve(&owner.out_dir, suffix);
        if has_candidate(ctx, projects, &generated) || projects.outputs.contains_key(&generated) {
            return None;
        }
        supported = true;
    }
    supported.then_some(strip_virtual_root(sheet)?.to_owned())
}

pub(crate) fn inferred_source(
    ctx: &CapturedResolutionContext,
    projects: &Projects,
    file: &str,
    spec: &str,
    resolved: Option<&str>,
) -> Option<(String, &'static str)> {
    if plain_specifier(spec) != spec || spec.contains(['%', '\\']) {
        return None;
    }
    let relative = spec.starts_with("./") || spec.starts_with("../");
    let output = if relative {
        posix_resolve(&posix_dirname(&posix_resolve(VIRTUAL_ROOT, file)), spec)
    } else {
        if !unmapped(ctx, projects, file, spec) {
            return None;
        }
        export_output(ctx, spec, resolved.is_some())?
    };
    strip_virtual_root(&output)?;
    if has_candidate(ctx, projects, &output) {
        return None;
    }
    if relative && output.ends_with(".module.css.js") {
        if projects.outputs.contains_key(&output) {
            return None;
        }
        return Some((wrapper_sheet(ctx, projects, file, &output)?, "css-wrapper"));
    }
    let source = projects.outputs.get(&output)?.as_ref()?;
    if resolved.is_some_and(|hit| hit != source)
        || !projects.owners.contains_key(source)
        || ctx.links.contains_key(source)
    {
        return None;
    }
    Some((
        source.clone(),
        if relative { "outDir" } else { "exports/outDir" },
    ))
}
