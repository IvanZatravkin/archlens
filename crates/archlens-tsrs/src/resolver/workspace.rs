use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use serde_json::Value;

use crate::config::{normalize_posix_path, posix_dirname};
use archlens_engine::glob_regex;
use archlens_types::ts::{ResolutionLimit, TsProgramInput, UncapturedEntry};

#[derive(Clone, Debug, Default)]
pub(crate) struct WorkspaceMembership {
    /// package name -> relative member directory
    pub(crate) members: HashMap<String, String>,
    /// package name -> ambiguous relative member directories
    pub(crate) ambiguous: HashMap<String, Vec<String>>,
    /// Workspace files that leave membership unknown: all of it, or one member's.
    pub(crate) errors: Vec<ResolutionLimit>,
    pub(super) redirects: Vec<String>,
}

pub(super) fn locked_types(input: &TsProgramInput, local: &mut HashSet<String>) -> HashSet<String> {
    let Some(lock) = input
        .files
        .get("package-lock.json")
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
    else {
        return HashSet::new();
    };
    let Some(packages) = lock["packages"].as_object() else {
        return HashSet::new();
    };
    for (key, value) in packages {
        if let Some((_, name)) = key.rsplit_once("node_modules/")
            && (value.get("link").is_some()
                || value["resolved"]
                    .as_str()
                    .is_some_and(|s| s.starts_with("file:")))
        {
            local.insert(name.to_owned());
        }
    }
    packages
        .iter()
        .filter_map(|(key, value)| {
            let name = key.strip_prefix("node_modules/@types/")?;
            let url = value["resolved"].as_str()?;
            (!name.contains('/')
                && !name.contains("__")
                && !local.contains(name)
                && !local.contains(&format!("@types/{name}"))
                && url.starts_with(&format!("https://registry.npmjs.org/@types/{name}/-/")))
            .then(|| name.to_owned())
        })
        .collect()
}

pub(super) const PNPM_WORKSPACE: &str = "pnpm-workspace.yaml";
pub(super) const ROOT_MANIFEST: &str = "package.json";

/// The capture as arch-engine lists it: the files it holds and those it only knows of.
pub(super) struct Listed<'a> {
    pub(super) files: &'a BTreeMap<String, String>,
    pub(super) links: &'a BTreeMap<String, String>,
    pub(super) uncaptured: &'a [UncapturedEntry],
}

impl<'a> Listed<'a> {
    fn text(&self, path: &str) -> Option<&'a str> {
        self.files
            .get(path)
            .or_else(|| self.files.get(self.links.get(path)?))
            .map(String::as_str)
    }

    fn paths(&self) -> BTreeSet<&'a str> {
        let unread = self.uncaptured.iter().filter(|u| u.kind == "file");
        (self.files.keys().chain(self.links.keys()))
            .map(String::as_str)
            .chain(unread.map(|u| u.path.as_str()))
            .collect()
    }

    fn present(&self, path: &str) -> bool {
        self.paths().contains(path) || self.uncaptured.iter().any(|u| u.path == path)
    }
}

fn workspace_error(file: &str, detail: impl Into<String>) -> ResolutionLimit {
    ResolutionLimit {
        file: Some(file.to_string()),
        detail: detail.into(),
    }
}

/// Every entry a non-empty static string, or nothing.
fn static_patterns<'a>(entries: impl Iterator<Item = Option<&'a str>>) -> Option<Vec<String>> {
    // JavaScript's `trim`, which unlike Rust's takes U+FEFF and leaves U+0085.
    let blank = |c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}');
    entries
        .map(|entry| {
            let entry = entry?;
            let body = entry.strip_prefix('!').unwrap_or(entry);
            (!body.trim_matches(blank).is_empty() && !entry.contains("${"))
                .then(|| entry.to_string())
        })
        .collect()
}

/// Whether any value carries a tag of its own. The reader keeps one and reads through it, where
/// arch-engine's parser warns about it and lists no member.
fn holds_tag(value: &serde_yaml_ng::Value) -> bool {
    use serde_yaml_ng::Value as Yaml;
    match value {
        // a bare `!` asks for no type of its own, and arch-engine's parser accepts it
        Yaml::Tagged(tagged) if tagged.tag == "!" => holds_tag(&tagged.value),
        Yaml::Tagged(_) => true,
        Yaml::Sequence(items) => items.iter().any(holds_tag),
        Yaml::Mapping(entries) => entries.iter().any(|(k, v)| holds_tag(k) || holds_tag(v)),
        _ => false,
    }
}

pub(super) fn override_selectors(value: &Value, selectors: &mut Vec<String>) {
    if let Some(map) = value.as_object() {
        for (key, target) in map {
            if !target.is_object() || target.get(".").is_some() {
                selectors.push(key.clone());
            }
            override_selectors(target, selectors);
        }
    }
}

/// The member patterns, and the file that lists them.
fn workspace_patterns(
    listed: &Listed,
    redirects: &mut Vec<String>,
) -> Result<(Vec<String>, &'static str), ResolutionLimit> {
    if listed.present(PNPM_WORKSPACE) {
        let file = PNPM_WORKSPACE;
        let text = listed.text(file).ok_or_else(|| {
            workspace_error(
                file,
                "pnpm-workspace.yaml is present in the snapshot inventory but was not captured",
            )
        })?;
        let root: serde_yaml_ng::Value =
            serde_yaml_ng::from_str(text).map_err(|e| workspace_error(file, e.to_string()))?;
        if !root.is_mapping() {
            let detail = "pnpm-workspace.yaml must define a YAML mapping";
            return Err(workspace_error(file, detail));
        }
        if holds_tag(&root) {
            let detail = "pnpm-workspace.yaml uses a tag that does not resolve";
            return Err(workspace_error(file, detail));
        }
        if let Some(map) = root.get("overrides").and_then(|v| v.as_mapping()) {
            redirects.extend(map.keys().filter_map(|key| key.as_str().map(str::to_owned)));
        }
        let Some(packages) = root.get("packages") else {
            return Ok((Vec::new(), file));
        };
        let packages = packages.as_sequence().ok_or_else(|| {
            workspace_error(file, "pnpm-workspace.yaml must define a packages sequence")
        })?;
        let patterns = static_patterns(packages.iter().map(|v| v.as_str())).ok_or_else(|| {
            let detail = "pnpm-workspace.yaml packages entries must be non-empty static strings";
            workspace_error(file, detail)
        })?;
        return Ok((patterns, file));
    }
    let file = ROOT_MANIFEST;
    let Some(text) = listed.text(file) else {
        let mut entries = listed
            .uncaptured
            .iter()
            .filter(|u| u.path == file)
            .peekable();
        let not_selected = entries.peek().is_some() && entries.all(|u| u.reason == "not-selected");
        if listed.present(file) && !not_selected {
            let detail = "package.json is present in the snapshot inventory but was not captured";
            return Err(workspace_error(file, detail));
        }
        return Ok((Vec::new(), file));
    };
    let manifest: Value =
        serde_json::from_str(text).map_err(|e| workspace_error(file, e.to_string()))?;
    let Value::Object(manifest) = manifest else {
        return Err(workspace_error(
            file,
            "package.json must contain a JSON object",
        ));
    };
    let patterns = match manifest.get("workspaces") {
        None => return Ok((Vec::new(), file)),
        Some(Value::Object(o)) => match o.get("packages") {
            None => return Ok((Vec::new(), file)),
            packages => packages,
        },
        workspaces => workspaces,
    };
    patterns
        .and_then(Value::as_array)
        .and_then(|list| static_patterns(list.iter().map(Value::as_str)))
        .map(|patterns| (patterns, file))
        .ok_or_else(|| {
            let detail = "package.json workspaces must list non-empty static string patterns";
            workspace_error(file, detail)
        })
}

pub(super) fn discover_workspace_membership(listed: &Listed) -> WorkspaceMembership {
    let failed = |error| WorkspaceMembership {
        errors: vec![error],
        ..WorkspaceMembership::default()
    };
    let mut redirects = Vec::new();
    let (patterns, source) = match workspace_patterns(listed, &mut redirects) {
        Ok(found) => found,
        Err(error) => return failed(error),
    };
    if patterns.is_empty() {
        return WorkspaceMembership {
            redirects,
            ..WorkspaceMembership::default()
        };
    }
    let mut includes = Vec::new();
    let mut excludes = Vec::new();
    for raw in patterns {
        let (is_exc, body) = match raw.strip_prefix('!') {
            Some(rest) => (true, rest),
            None => (false, raw.as_str()),
        };
        let norm = normalize_posix_path(&body.replace('\\', "/"));
        if norm == ".." || norm.starts_with("../") || norm.starts_with('/') {
            continue;
        }
        let manifest_pat = if norm == "." {
            "package.json".to_string()
        } else {
            format!("{norm}/package.json")
        };
        // arch-engine throws on a pattern it can't read and lists no member at all. No extension
        // ignores case here: every pattern ends in `package.json`.
        let Some(matcher) = glob_regex(&manifest_pat, |_| false) else {
            return failed(workspace_error(
                source,
                format!("Invalid source glob: {manifest_pat}"),
            ));
        };
        if is_exc {
            excludes.push(matcher);
        } else {
            includes.push(matcher);
        }
    }
    if includes.is_empty() {
        return WorkspaceMembership::default();
    }

    let mut grouped: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut errors = Vec::new();
    for path in listed.paths() {
        if !path.ends_with("/package.json") {
            continue;
        }
        let matched =
            includes.iter().any(|g| g.is_match(path)) && !excludes.iter().any(|g| g.is_match(path));
        if !matched {
            continue;
        }
        let Some(text) = listed.text(path) else {
            let detail =
                format!("{path} is present in the snapshot inventory but was not captured");
            errors.push(workspace_error(path, detail));
            continue;
        };
        let val: Value = match serde_json::from_str(text) {
            Ok(val) => val,
            Err(error) => {
                errors.push(workspace_error(path, error.to_string()));
                continue;
            }
        };
        if !val.is_object() {
            let detail = format!("{path} must contain a JSON object");
            errors.push(workspace_error(path, detail));
            continue;
        }
        let Some(name) = val
            .get("name")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
        else {
            continue;
        };
        let dir = posix_dirname(path);
        grouped.entry(name.to_string()).or_default().push(dir);
    }

    let mut membership = WorkspaceMembership {
        errors,
        redirects,
        ..WorkspaceMembership::default()
    };
    for (name, mut dirs) in grouped {
        // as `.sort()` without a comparator: by UTF-16 units
        dirs.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        if dirs.len() == 1 {
            membership
                .members
                .insert(name, dirs.into_iter().next().unwrap());
        } else {
            membership.ambiguous.insert(name, dirs);
        }
    }
    membership
}
