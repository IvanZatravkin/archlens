//! Mirrors `src/core/config.ts`: data-only JSON/YAML configuration, refusing executable scripts.

use archlens_types::{Config, Rule};
use serde_json::{Map, Value};
use thiserror::Error;

use crate::diagram::config::validate_diagram_config;
use crate::execution_config::validate_execution_config;
use crate::js::{json_number, json_parse};
use crate::util::assert_path;
use crate::validate::{assert_allowed_keys, safe_integer};
use crate::yaml;

mod channels;
mod shader;
pub use shader::check_wgsl_patterns;

// @topic schema-validation
#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("{0}")]
    Invalid(String),
}

impl From<String> for ConfigError {
    fn from(message: String) -> Self {
        Self::Invalid(message)
    }
}

const ALLOWED_TOP_KEYS: &[&str] = &[
    "project",
    "include",
    "exclude",
    "generated",
    "tests",
    "rules",
    "maxFileBytes",
    "maxFiles",
    "maxTotalBytes",
    "execution",
    "diagrams",
    "frame",
    "wgsl",
    "channels",
];

const ALLOWED_RULE_EDGE_KINDS: &[&str] = &[
    "import",
    "type-import",
    "reexport",
    "call",
    "construct",
    "reference",
    "type-reference",
    "heritage",
    "jsx",
];

fn validate_rule(value: &Value, index: usize) -> Result<Rule, String> {
    let rule: &Map<String, Value> = value
        .as_object()
        .ok_or_else(|| format!("rules[{index}] must be an object"))?;
    assert_allowed_keys(
        rule,
        &["name", "from", "to", "kinds", "severity"],
        &format!("rules[{index}]"),
    )?;
    let text = |key: &str| {
        rule.get(key)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .ok_or_else(|| format!("rules[{index}].{key} must be a nonempty string"))
    };
    let (name, from, to) = (text("name")?, text("from")?, text("to")?);
    let severity = match rule.get("severity") {
        Some(s) => Some(
            s.as_str()
                .filter(|s| matches!(*s, "error" | "warning"))
                .ok_or_else(|| format!("rules[{index}].severity must be error or warning"))?
                .to_string(),
        ),
        None => None,
    };
    let supported = |k: &Value| {
        k.as_str()
            .filter(|k| ALLOWED_RULE_EDGE_KINDS.contains(k))
            .map(str::to_string)
    };
    let kinds = match rule.get("kinds") {
        Some(k) => Some(
            k.as_array()
                .filter(|a| !a.is_empty())
                .and_then(|a| a.iter().map(supported).collect::<Option<Vec<_>>>())
                .ok_or_else(|| {
                    format!("rules[{index}].kinds contains an unsupported relationship kind")
                })?,
        ),
        None => None,
    };
    Ok(Rule {
        name,
        from,
        to,
        kinds,
        severity,
    })
}

// @topic schema-validation
/// A configuration as the user wrote it. The analysis reads the typed values (through `Deref`);
/// the fingerprint and the cache key hash the object TypeScript holds, in its key order. It is
/// built only from that object, so the two cannot drift apart.
#[derive(Clone, Debug)]
pub struct UserConfig {
    config: Config,
    written: Value,
}

impl UserConfig {
    pub fn written(&self) -> &Value {
        &self.written
    }

    /// `--project`: `validateConfig({ ...config, project })`, where a key already written keeps
    /// its place and a new one comes last.
    pub fn set_project(&mut self, project: &str) -> Result<(), ConfigError> {
        assert_path(project)?;
        self.replace_project(project);
        Ok(())
    }

    /// `config.project = project`: not checked here, so a bad path is refused by the analysis.
    pub fn replace_project(&mut self, project: &str) {
        self.config.project = Some(project.to_string());
        if let Some(written) = self.written.as_object_mut() {
            written.insert("project".into(), project.into());
        }
    }
}

impl Default for UserConfig {
    /// `validateConfig({})`.
    fn default() -> Self {
        Self {
            config: Config::default(),
            written: Value::Object(Default::default()),
        }
    }
}

impl std::ops::Deref for UserConfig {
    type Target = Config;

    fn deref(&self) -> &Config {
        &self.config
    }
}

// @topic schema-validation
/// Parse data-only JSON or YAML config; refuses executable JS/TS config scripts.
pub fn parse_data_only_config(
    text: &str,
    file_path: Option<&str>,
) -> Result<UserConfig, ConfigError> {
    if let Some(fp) = file_path {
        let lower = fp.to_ascii_lowercase();
        if [".js", ".ts", ".cjs", ".mjs", ".cts", ".mts"]
            .iter()
            .any(|ext| lower.ends_with(ext))
        {
            return Err(ConfigError::Invalid(format!(
                "Refusing executable config \"{fp}\"; --config accepts data-only JSON or YAML files."
            )));
        }
        if lower.ends_with(".yaml") || lower.ends_with(".yml") {
            // `parse(text, { schema: 'core', maxAliasCount: 0 })` of the `yaml` package.
            let document = yaml::parse(text).map_err(ConfigError::Invalid)?;
            return validate_config_value(&document.map_or(Value::Null, as_json));
        }
    }
    validate_config_value(&json_parse(text)?)
}

/// What `parse` hands TypeScript, as JSON.
fn as_json(node: yaml::Node) -> Value {
    match node.value {
        yaml::Value::Null => Value::Null,
        yaml::Value::Bool(b) => Value::Bool(b),
        yaml::Value::Num(x) => json_number(x),
        yaml::Value::Str(s) => Value::String(s),
        yaml::Value::List(items) => items.into_iter().map(as_json).collect(),
        yaml::Value::Map(entries) => Value::Object(
            entries
                .into_iter()
                .map(|(key, value)| (key, as_json(value)))
                .collect(),
        ),
    }
}

// @topic schema-validation
/// Strictly validate a config JSON object, rejecting unknown keys and bad field shapes.
pub fn validate_config_value(val: &Value) -> Result<UserConfig, ConfigError> {
    let data = val
        .as_object()
        .ok_or_else(|| ConfigError::Invalid("Configuration must be a JSON object".into()))?;
    if let Some((key, _)) = crate::js::object_entries(data)
        .into_iter()
        .find(|(key, _)| !ALLOWED_TOP_KEYS.contains(&key.as_str()))
    {
        return Err(format!("Unknown configuration key: {key}").into());
    }

    let mut cfg = Config::default();

    if let Some(p) = data.get("project") {
        let project = p
            .as_str()
            .ok_or_else(|| "project must be a repository-relative string".to_string())?;
        assert_path(project)?;
        cfg.project = Some(project.to_string());
    }

    for (key, slot) in [
        ("include", &mut cfg.include),
        ("exclude", &mut cfg.exclude),
        ("generated", &mut cfg.generated),
        ("tests", &mut cfg.tests),
    ] {
        if let Some(v) = data.get(key) {
            let glob = |p: &Value| p.as_str().filter(|s| !s.is_empty()).map(str::to_string);
            let patterns = v
                .as_array()
                .and_then(|a| a.iter().map(glob).collect::<Option<Vec<_>>>())
                .ok_or_else(|| format!("{key} must be an array of nonempty globs"))?;
            *slot = Some(patterns);
        }
    }

    let limit = |key: &str| {
        data.get(key)
            .map(|v| {
                safe_integer(Some(v))
                    .filter(|&n| n >= 1.0)
                    .map(|n| n as u64)
                    .ok_or_else(|| format!("{key} must be a positive integer"))
            })
            .transpose()
    };
    cfg.max_file_bytes = limit("maxFileBytes")?;
    cfg.max_files = limit("maxFiles")?.map(|n| usize::try_from(n).unwrap_or(usize::MAX));
    cfg.max_total_bytes = limit("maxTotalBytes")?;

    if let Some(v) = data.get("rules") {
        let rules = v
            .as_array()
            .ok_or_else(|| "rules must be an array".to_string())?;
        cfg.rules = Some(
            rules
                .iter()
                .enumerate()
                .map(|(i, rule)| validate_rule(rule, i))
                .collect::<Result<_, _>>()?,
        );
    }

    if let Some(v) = data.get("execution") {
        validate_execution_config(Some(v))?;
    }
    if let Some(v) = data.get("diagrams") {
        validate_diagram_config(Some(v))?;
    }
    if let Some(v) = data.get("frame") {
        shader::validate_frame_config(v)?;
    }
    if let Some(v) = data.get("wgsl") {
        shader::validate_wgsl_config(v)?;
    }
    if let Some(v) = data.get("channels") {
        cfg.channels = Some(channels::validate_channels_config(v)?);
    }

    cfg.execution = data.get("execution").cloned();
    cfg.diagrams = data.get("diagrams").cloned();
    cfg.frame = data.get("frame").cloned();
    cfg.wgsl = data.get("wgsl").cloned();

    let mut written = val.clone();
    // `validateConfig` puts the checked channels, rebuilt, in place of the written ones.
    if let (Some(channels), Some(object)) = (&cfg.channels, written.as_object_mut()) {
        object.insert("channels".into(), serde_json::json!(channels));
    }
    Ok(UserConfig {
        config: cfg,
        written,
    })
}

#[cfg(test)]
mod tests;
