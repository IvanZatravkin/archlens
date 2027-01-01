//! Static URL evidence. Neither the server config nor the build scripts run.
use std::collections::{HashMap, HashSet};

use archlens_engine::posix_path::{basename, dirname, join_normalize};
use archlens_tsrs::TsSession;
use archlens_types::ts_types::{EngineEntity, TypeScriptCollectionOutput};
use archlens_types::{EngineSnapshot, NodeId, SyntaxKind as K};
use serde_json::json;

use super::super::sites::{location, missing_import};
use super::super::{PROVIDER, ProviderOutput};
use crate::require_binding::{binding_key, is_node_binding, local_bindings};

type Route = (String, &'static str);

#[derive(Default)]
pub(super) struct PublicDir {
    root: Option<String>,
    // None records competing producers, including a captured output.
    outputs: HashMap<String, Option<Route>>,
}

impl PublicDir {
    pub(super) fn read(
        session: &mut TsSession<'_>,
        snapshot: &EngineSnapshot,
        facts: &TypeScriptCollectionOutput,
    ) -> Self {
        let mut result = Self::default();
        let Some(root) = public_dir(session) else {
            return result;
        };
        // Relocating a copy can change its imports. Only map leaf scripts back to source.
        let consumers: HashSet<_> = facts
            .evidence
            .module_sites
            .iter()
            .map(|s| &s.span.file)
            .collect();
        for (file, source) in &snapshot.files {
            if !file.ends_with(".sh") {
                continue;
            }
            let Some(routes) = outputs(file, source, &mut result.outputs) else {
                // An unsupported write can also replace a captured file.
                return Self::default();
            };
            for (path, route) in routes {
                let ambiguous = route.1 == "publicDir/copy" && consumers.contains(&route.0);
                result
                    .outputs
                    .entry(path)
                    .and_modify(|v| *v = None)
                    .or_insert((!ambiguous).then_some(route));
            }
        }
        for path in &snapshot.inventory {
            if let Some(entry) = result.outputs.get_mut(path) {
                *entry = None;
            }
        }
        result.root = Some(root);
        result
    }

    pub(super) fn resolve(&self, url: &str, rank: &HashMap<&str, usize>) -> Option<Route> {
        let name = url.strip_prefix('/')?;
        if !safe_path(name) || !(name.ends_with(".js") || name.ends_with(".mjs")) {
            return None;
        }
        let path = format!("{}/{name}", self.root.as_ref()?);
        if path
            .match_indices('/')
            .any(|(i, _)| self.outputs.contains_key(&path[..i]))
        {
            return None;
        }
        match self.outputs.get(&path) {
            None => rank
                .contains_key(path.as_str())
                .then_some((path, "publicDir")),
            Some(None) => None,
            Some(Some((source, "publicDir/copy"))) if !rank.contains_key(source.as_str()) => None,
            Some(route) => route.clone(),
        }
    }
}

fn public_dir(session: &mut TsSession<'_>) -> Option<String> {
    let configs: Vec<_> = ["ts", "js", "mts", "mjs", "cts", "cjs"]
        .into_iter()
        .filter_map(|ext| session.file_for_path(&format!("rsbuild.config.{ext}")))
        .collect();
    let &[file] = configs.as_slice() else {
        return None;
    };
    let statements = session.ast().file_statements(file);
    let mut exports = statements
        .iter()
        .filter(|&&n| session.read().node_kind(n) == K::ExportAssignment);
    let &export = exports.next()?;
    if exports.next().is_some() {
        return None;
    }
    let mut config = session.ast().node_expression(export)?;
    if session.read().node_kind(config) == K::CallExpression {
        let callee = session.ast().node_expression(config)?;
        let bindings = local_bindings(session, callee).ok()?;
        let &[decl] = bindings.as_slice() else {
            return None;
        };
        if binding_key(session, decl).as_deref() != Some("defineConfig")
            || !is_node_binding(session, decl, "@rsbuild/core").ok()?
        {
            return None;
        }
        let args = session.ast().node_call_arguments(config);
        let &[arg] = args.as_slice() else { return None };
        config = arg;
    }
    let server = property(session, config, "server")?;
    let public = property(session, server, "publicDir")?;
    let name = property(session, public, "name")?;
    if !session.read().node_kind(name).is_string_literal_like() {
        return None;
    }
    let value = session.read().node_literal_text(name)?;
    let dir = value
        .strip_prefix("./")
        .unwrap_or(&value)
        .trim_end_matches('/');
    safe_path(dir).then(|| dir.to_string())
}

fn property(session: &mut TsSession<'_>, object: NodeId, key: &str) -> Option<NodeId> {
    if session.read().node_kind(object) != K::ObjectLiteralExpression {
        return None;
    }
    let mut found = None;
    for field in session.ast().node_object_literal_properties(object) {
        let name = session.ast().node_declaration_name(field)?;
        let text = session.read().node_literal_text(name)?;
        if key == "publicDir" && text == "base" {
            let base = session.ast().node_variable_initializer(field)?;
            if session.read().node_kind(field) != K::PropertyAssignment
                || session.read().node_literal_text(base).as_deref() != Some("/")
            {
                return None;
            }
        }
        if text == key {
            if found.is_some() || session.read().node_kind(field) != K::PropertyAssignment {
                return None;
            }
            found = Some(session.ast().node_variable_initializer(field)?);
        }
    }
    found
}

fn safe_path(path: &str) -> bool {
    path.split('/').all(|part| {
        !matches!(part, "" | "." | "..")
            && part
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
    })
}

// Accept only literal output directives in a script with an established working
// directory. Skip quoted heredoc bodies as a unit, even if they resemble commands.
fn outputs(
    file: &str,
    source: &str,
    blocked: &mut HashMap<String, Option<Route>>,
) -> Option<Vec<(String, Route)>> {
    let mut lines = source.lines();
    let mut cwd = None;
    let mut produced = Vec::new();
    while let Some(line) = lines.next() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') || line == "set -euo pipefail" {
            continue;
        }
        if cwd.is_none() {
            cwd = Some(match line {
                r#"cd "$(dirname "$0")""# => dirname(file).to_string(),
                r#"cd "$(dirname "$0")/..""# => join_normalize(dirname(file), "..")?,
                _ => return Some(produced),
            });
            continue;
        }
        let cwd = cwd.as_deref()?;
        let tokens: Vec<_> = line.split_whitespace().collect();
        match tokens.as_slice() {
            ["cat", ">", target, marker] if safe_path(target) => {
                let end = marker.strip_prefix("<<'")?.strip_suffix('\'')?;
                if !safe_path(end) {
                    return None;
                }
                lines.find(|s| *s == end)?;
                let path = join_normalize(cwd, target)?;
                produced.push((path.clone(), (path, "publicDir/heredoc")));
            }
            ["cp", source, target] if safe_path(source) && safe_path(target) => {
                produced.push((
                    join_normalize(cwd, target)?,
                    (join_normalize(cwd, source)?, "publicDir/copy"),
                ));
            }
            ["for", key, "in", values @ .., "do"] => {
                let assignment = lines.next()?.trim();
                if lines.next()?.trim() != "done" || !values.last()?.ends_with(';') {
                    return None;
                }
                for value in values {
                    let value = value.trim_end_matches(';');
                    if !safe_path(value) || value.contains('/') {
                        return None;
                    }
                    let invocation =
                        assignment.replace(&format!("${key}\""), &format!("{value}\""));
                    let path = glue(cwd, &invocation)?;
                    produced.push((path.clone(), (path, "publicDir/wasm-bindgen")));
                }
            }
            ["wasm-bindgen", ..] => {
                let path = glue(cwd, line)?;
                produced.push((path.clone(), (path, "publicDir/wasm-bindgen")));
            }
            ["[", "-f", target, "]", "||", "{", "echo", ..]
                if safe_path(target)
                    && line
                        .strip_prefix(&format!("[ -f {target} ] || {{ echo \""))
                        .and_then(|s| s.strip_suffix("\" >&2; exit 1; }"))
                        .is_some_and(|s| !s.contains(['"', '$', '`', '\\'])) => {}
            _ if line.contains([';', '&', '|', '>', '<', '\\', '\'', '`'])
                || !line.matches('"').count().is_multiple_of(2) =>
            {
                return None;
            }
            ["cp", source, target] if target.ends_with('/') && safe_path(basename(source)) => {
                let path = format!("{target}{}", basename(source));
                if !safe_path(&path) {
                    return None;
                }
                blocked.insert(join_normalize(cwd, &path)?, None);
            }
            ["ln", _, target] | ["ln", "-sf" | "-sfn" | "-s", _, target] if safe_path(target) => {
                blocked.insert(join_normalize(cwd, target)?, None);
            }
            ["cargo", "build", ..] | ["node" | "ls", ..] => {}
            _ if line.starts_with("./")
                || line.split_once('=').is_some_and(|(key, _)| safe_path(key)) => {}
            _ => return None,
        }
    }
    Some(produced)
}

fn glue(cwd: &str, line: &str) -> Option<String> {
    if line.contains([';', '&', '|']) {
        return None;
    }
    let tokens: Vec<_> = line.split_whitespace().collect();
    let [
        "wasm-bindgen",
        "--target",
        "web",
        "--out-dir",
        dir,
        "--out-name",
        name,
        wasm,
    ] = tokens.as_slice()
    else {
        return None;
    };
    let name = name
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .unwrap_or(name);
    if !safe_path(dir)
        || !safe_path(name)
        || name.contains('/')
        || !wasm.trim_matches('"').ends_with(".wasm")
    {
        return None;
    }
    join_normalize(cwd, &format!("{dir}/{name}.js"))
}

/// A build directive establishes the served URL. The dependencies of the generated
/// body stay uncollected. Keep it out of files() and stop transitive proof here.
pub(super) fn generated(
    path: &str,
    route: Option<&str>,
    output: &mut ProviderOutput,
) -> Option<String> {
    let via = route?;
    if !matches!(via, "publicDir/heredoc" | "publicDir/wasm-bindgen") {
        return None;
    }
    let id = format!("{PROVIDER}:generated:{path}");
    if !output.entities.iter().any(|entity| entity.id == id) {
        output.entities.push(EngineEntity {
            id: id.clone(),
            provider: PROVIDER.into(),
            kind: "generated".into(),
            subkind: None,
            name: Some(basename(path).into()),
            qualified_name: Some(path.into()),
            exported: None,
            location: location(path, 1, 1, None),
            certainty: "inferred".into(),
            text: None,
            attrs: Some(json!({"inferredFrom": via, "captured": false})),
        });
        missing_import(
            output,
            path.into(),
            format!("Imports of generated output {path} were not collected"),
            0,
        );
    }
    Some(id)
}
