//! Named gaps where `usingFiles` may undercount unmodeled Rust or partial provider references.

use std::collections::{BTreeSet, HashMap, HashSet};

use archlens_types::graph::ProviderOutput;
use archlens_types::{EngineEntity, EngineRelation};

use super::{EXPORT_INDEX, REL_CALLS, REL_IMPORTS, REL_REEXPORTS, attr_str, gap, is_rust_provider};

const SAMPLE_LIMIT: usize = 5;

pub(super) struct Reexport {
    pub(super) file: String,
    pub(super) name: Option<String>,
    pub(super) alias: Option<String>,
}

pub(super) fn target_file<'a>(
    rel: &'a EngineRelation,
    mods: &HashMap<&str, &'a str>,
) -> Option<&'a str> {
    attr_str(&rel.attrs, "targetFile")
        .or_else(|| rel.to.as_deref().and_then(|id| mods.get(id).copied()))
}

pub(super) struct RustGapContext<'a> {
    pub(super) code: &'a [ProviderOutput],
    pub(super) exported: &'a [&'a EngineEntity],
    pub(super) mods: &'a HashMap<&'a str, &'a str>,
    pub(super) reexports: &'a HashMap<String, Vec<Reexport>>,
    pub(super) res_map: &'a HashMap<&'a str, &'a str>,
    pub(super) sites: &'a HashMap<&'a str, &'a EngineEntity>,
    pub(super) users: &'a HashMap<&'a str, HashSet<&'a str>>,
    pub(super) explicit_importers: &'a HashMap<&'a str, HashSet<&'a str>>,
    pub(super) barrel_call_misses: &'a [(&'a str, &'a str, Option<&'a str>)],
}

struct RustSignals<'a> {
    glob_importers: HashMap<&'a str, HashSet<&'a str>>,
    module_importers: HashMap<&'a str, HashSet<&'a str>>,
    type_refs: HashMap<&'a str, HashSet<&'a str>>,
    unresolved_calls: HashMap<&'a str, HashSet<&'a str>>,
    rev_reexports: HashMap<&'a str, Vec<(&'a str, &'a Reexport)>>,
}

pub(super) fn emit_rust_gaps(cx: &RustGapContext<'_>, output: &mut ProviderOutput) {
    let signals = collect_signals(cx);
    for decl in cx.exported.iter().filter(|e| is_rust_provider(&e.provider)) {
        let Some(name) = decl.name.as_deref().filter(|n| !n.is_empty()) else {
            continue;
        };
        let owner = decl.location.file.as_str();
        let counted = cx.users.get(decl.id.as_str());
        let (in_scope, visible_names) = scope_files_and_names(
            owner,
            name,
            &signals.rev_reexports,
            cx.explicit_importers.get(decl.id.as_str()),
        );
        let mut suspects = collect_scope_suspects(owner, counted, &in_scope, &signals);
        for sym in &visible_names {
            for map in [&signals.type_refs, &signals.unresolved_calls] {
                if let Some(files) = map.get(sym) {
                    insert_uncounted(owner, counted, files.iter().copied(), &mut suspects);
                }
            }
        }
        for &(barrel, consumer, target_name) in cx.barrel_call_misses {
            if in_scope.contains(barrel)
                && target_name.is_none_or(|n| visible_names.contains(n))
                && consumer != owner
                && counted.is_none_or(|c| !c.contains(consumer))
            {
                suspects.insert(consumer);
            }
        }
        if !suspects.is_empty() {
            let count = counted.map_or(0, HashSet::len);
            let sample = format_sample(&suspects);
            gap(
                output,
                &[EXPORT_INDEX],
                Some(owner),
                Some(&decl.id),
                format!(
                    "usingFiles for {name} is a lower bound ({count} counted); {} uncounted file(s) may reference it via glob/module import or unresolved type/call path: {sample}.",
                    suspects.len()
                ),
            );
        }
    }
}

fn collect_scope_suspects<'a>(
    owner: &str,
    counted: Option<&HashSet<&'a str>>,
    in_scope: &HashSet<&'a str>,
    signals: &RustSignals<'a>,
) -> BTreeSet<&'a str> {
    let mut suspects = BTreeSet::new();
    let mut glob_queue: Vec<&str> = in_scope.iter().copied().collect();
    let mut glob_seen: HashSet<&str> = glob_queue.iter().copied().collect();
    while let Some(scope) = glob_queue.pop() {
        if let Some(consumers) = signals.glob_importers.get(scope) {
            for &file in consumers {
                if glob_seen.insert(file) {
                    glob_queue.push(file);
                }
                if file != owner && counted.is_none_or(|c| !c.contains(file)) {
                    suspects.insert(file);
                }
            }
        }
        if let Some(mod_users) = signals.module_importers.get(scope) {
            insert_uncounted(owner, counted, mod_users.iter().copied(), &mut suspects);
        }
    }
    suspects
}

fn insert_uncounted<'a>(
    owner: &str,
    counted: Option<&HashSet<&'a str>>,
    files: impl Iterator<Item = &'a str>,
    out: &mut BTreeSet<&'a str>,
) {
    for file in files {
        if file != owner && counted.is_none_or(|c| !c.contains(file)) {
            out.insert(file);
        }
    }
}

fn collect_signals<'a>(cx: &RustGapContext<'a>) -> RustSignals<'a> {
    let mut external_crates: HashMap<&'a str, HashSet<&'a str>> = HashMap::new();
    for entity in cx
        .code
        .iter()
        .filter(|p| is_rust_provider(&p.provider))
        .flat_map(|p| &p.entities)
    {
        if entity.kind == "site"
            && entity.subkind.as_deref() == Some("use")
            && attr_str(&entity.attrs, "resolution") == Some("external")
            && let Some(krate) = attr_str(&entity.attrs, "crateName")
        {
            external_crates
                .entry(entity.location.file.as_str())
                .or_default()
                .insert(krate);
        }
    }

    let type_refs = collect_type_refs(cx.code, &external_crates);
    let mut glob_importers: HashMap<&'a str, HashSet<&'a str>> = HashMap::new();
    let mut module_importers: HashMap<&'a str, HashSet<&'a str>> = HashMap::new();
    let mut unresolved_calls: HashMap<&'a str, HashSet<&'a str>> = HashMap::new();
    for rel in cx
        .code
        .iter()
        .filter(|p| is_rust_provider(&p.provider))
        .flat_map(|p| &p.relations)
    {
        if rel.external == Some(true) {
            continue;
        }
        if matches!(rel.kind.as_str(), REL_IMPORTS | REL_REEXPORTS) {
            record_import_signal(
                rel,
                cx.mods,
                cx.res_map,
                cx.sites,
                &mut glob_importers,
                &mut module_importers,
            );
        } else if rel.kind == REL_CALLS && !rel.resolved {
            record_unresolved_call(rel, cx.sites, &external_crates, &mut unresolved_calls);
        }
    }

    let mut rev_reexports: HashMap<&'a str, Vec<(&'a str, &'a Reexport)>> = HashMap::new();
    for (barrel, list) in cx.reexports {
        for r in list {
            rev_reexports
                .entry(r.file.as_str())
                .or_default()
                .push((barrel.as_str(), r));
        }
    }

    RustSignals {
        glob_importers,
        module_importers,
        type_refs,
        unresolved_calls,
        rev_reexports,
    }
}

fn collect_type_refs<'a>(
    code: &'a [ProviderOutput],
    external_crates: &HashMap<&'a str, HashSet<&'a str>>,
) -> HashMap<&'a str, HashSet<&'a str>> {
    let mut type_refs: HashMap<&'a str, HashSet<&'a str>> = HashMap::new();
    for entity in code
        .iter()
        .filter(|p| is_rust_provider(&p.provider))
        .flat_map(|p| &p.entities)
    {
        if entity.kind != "site" || entity.subkind.as_deref() != Some("type-reference") {
            continue;
        }
        let attrs = &entity.attrs;
        if attrs
            .as_ref()
            .and_then(|a| a.get("isTypeParameter"))
            .and_then(serde_json::Value::as_bool)
            == Some(true)
            || attrs
                .as_ref()
                .and_then(|a| a.get("resolved"))
                .and_then(serde_json::Value::as_bool)
                == Some(true)
        {
            continue;
        }
        let Some(raw) = entity.text.as_deref().filter(|n| !n.is_empty()) else {
            continue;
        };
        let file = entity.location.file.as_str();
        let ext = external_crates.get(file);
        if is_foreign_path(raw, ext)
            || attr_str(attrs, "writtenType").is_some_and(|w| is_foreign_path(w, ext))
        {
            continue;
        }
        let leaf = raw.rsplit("::").next().unwrap_or(raw).trim();
        if !leaf.is_empty() {
            type_refs.entry(leaf).or_default().insert(file);
        }
    }
    type_refs
}

fn record_import_signal<'a>(
    rel: &'a EngineRelation,
    mods: &HashMap<&str, &'a str>,
    res_map: &HashMap<&str, &str>,
    sites: &HashMap<&str, &'a EngineEntity>,
    glob_importers: &mut HashMap<&'a str, HashSet<&'a str>>,
    module_importers: &mut HashMap<&'a str, HashSet<&'a str>>,
) {
    let Some(&consumer) = mods.get(rel.from.as_str()) else {
        return;
    };
    let ok_res = rel
        .site
        .as_deref()
        .is_none_or(|id| matches!(res_map.get(id).copied(), Some("local" | "unverified")));
    if !ok_res {
        return;
    }
    let Some(target) = target_file(rel, mods) else {
        return;
    };
    let target_name = attr_str(&rel.attrs, "targetName");
    let is_glob = target_name == Some("*")
        || attr_str(&rel.attrs, "targetPath").is_some_and(|p| p.ends_with("::*"))
        || rel
            .site
            .as_deref()
            .and_then(|id| sites.get(id))
            .and_then(|s| s.text.as_deref())
            .is_some_and(|t| t.ends_with("::*"));
    if is_glob {
        glob_importers.entry(target).or_default().insert(consumer);
    } else if target_name.is_none() {
        module_importers.entry(target).or_default().insert(consumer);
    }
}

fn record_unresolved_call<'a>(
    rel: &'a EngineRelation,
    sites: &HashMap<&str, &'a EngineEntity>,
    external_crates: &HashMap<&'a str, HashSet<&'a str>>,
    unresolved_calls: &mut HashMap<&'a str, HashSet<&'a str>>,
) {
    if attr_str(&rel.attrs, "reason") == Some("dispatch") {
        return;
    }
    let site = sites.get(rel.from.as_str()).copied();
    if site.is_some_and(|s| attr_str(&s.attrs, "callKind") == Some("macro")) {
        return;
    }
    let file = site.map_or(rel.location.file.as_str(), |s| s.location.file.as_str());
    let Some(text) = site
        .and_then(|s| s.text.as_deref())
        .or(rel.to_text.as_deref())
    else {
        return;
    };
    if text.ends_with('!') || is_foreign_path(text, external_crates.get(file)) {
        return;
    }
    for segment in text.split("::") {
        let seg = segment.trim();
        if !seg.is_empty() && !matches!(seg, "crate" | "self" | "super") {
            unresolved_calls.entry(seg).or_default().insert(file);
        }
    }
}

fn is_foreign_path(path: &str, external_in_file: Option<&HashSet<&str>>) -> bool {
    let trimmed = path.trim().trim_start_matches("::");
    let Some((first, _)) = trimmed.split_once("::") else {
        return false;
    };
    let root = first.trim();
    matches!(root, "std" | "core" | "alloc")
        || external_in_file.is_some_and(|ext| ext.contains(root))
}

fn scope_files_and_names<'a>(
    owner: &'a str,
    name: &'a str,
    rev_reexports: &HashMap<&'a str, Vec<(&'a str, &'a Reexport)>>,
    explicit: Option<&HashSet<&'a str>>,
) -> (HashSet<&'a str>, HashSet<&'a str>) {
    let mut files = HashSet::from([owner]);
    let mut names = HashSet::from([name]);
    let mut visited = HashSet::new();
    let mut stack = vec![(owner, name)];
    while let Some((file, sym)) = stack.pop() {
        if !visited.insert((file, sym)) {
            continue;
        }
        let Some(entries) = rev_reexports.get(file) else {
            continue;
        };
        for &(barrel, r) in entries {
            let exposed = match (r.name.as_deref(), r.alias.as_deref()) {
                (Some(orig), Some(alias)) if orig == sym => alias,
                (Some(orig), None) if orig == sym => orig,
                (None, None) => sym,
                _ => continue,
            };
            files.insert(barrel);
            names.insert(exposed);
            stack.push((barrel, exposed));
        }
    }
    if let Some(importers) = explicit {
        files.extend(importers.iter().copied());
    }
    (files, names)
}

fn format_sample(files: &BTreeSet<&str>) -> String {
    let items: Vec<&str> = files.iter().copied().take(SAMPLE_LIMIT).collect();
    if files.len() > SAMPLE_LIMIT {
        format!(
            "{}, and {} more",
            items.join(", "),
            files.len() - SAMPLE_LIMIT
        )
    } else {
        items.join(", ")
    }
}
