use regex::Regex;
use serde_json::{Map, Value};

use archlens_engine::{source_glob, utf16_cmp};
use archlens_types::graph::attach::Family;
use archlens_types::{EngineRelation, is_js_space};

// @topic query-engine-evaluation
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct QueryError {
    /// `not-collected`, `none`, `invalid-step` and the rest of arch-engine's codes.
    pub code: String,
    pub message: String,
}

impl QueryError {
    pub(super) fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

pub(super) fn invalid(message: impl Into<String>) -> QueryError {
    QueryError::new("invalid-step", message)
}

pub(super) enum Evidence {
    None,
    Registered,
    OrNative(fn(&str) -> Option<&'static str>),
    LinkRole,
}

impl Evidence {
    pub(super) fn kind<'a>(&self, arg: Option<&'a Value>) -> Option<&'a str> {
        match self {
            Self::None | Self::LinkRole => None,
            Self::Registered | Self::OrNative(_) => arg?.get("kind")?.as_str(),
        }
    }

    pub(super) fn resolve(&self, families: &[Family], arg: Option<&Value>) -> Option<Family> {
        match self {
            Self::None => None,
            Self::Registered | Self::OrNative(_) => {
                let kind = self.kind(arg)?;
                families.iter().find(|f| f.kind == kind).copied()
            }
            Self::LinkRole => {
                let arg = arg?;
                if arg.get("kind")?.as_str()? != "extension-link" {
                    return None;
                }
                let role = arg.get("role")?.as_str()?;
                if is_blank(role) {
                    return None;
                }
                families
                    .iter()
                    .find(|f| f.link_roles.contains(&role))
                    .copied()
            }
        }
    }
}

pub(super) struct Spec {
    pub(super) first: First,
    pub(super) required: bool,
    pub(super) evidence: Evidence,
}

pub(super) struct Argument<'s> {
    pub(super) name: &'s str,
    pub(super) number: usize,
    pub(super) raw: Option<&'s Value>,
    pub(super) value: Option<&'s Value>,
}

impl<'s> Argument<'s> {
    pub(super) fn error(&self, message: &str) -> QueryError {
        invalid(format!("Step {} ({}): {message}", self.number, self.name))
    }

    pub(super) fn check(&self, accepts: impl FnOnce(&Value) -> bool) -> Result<(), QueryError> {
        if let Some(raw) = self.raw
            && !accepts(raw)
        {
            return Err(self.error(&format!("bad argument {}.", stringify(raw))));
        }
        Ok(())
    }

    pub(super) fn required(&self) -> &'s Value {
        self.value.expect("required argument")
    }

    pub(super) fn text(&self, key: &str) -> Option<String> {
        self.value?.get(key)?.as_str().map(str::to_string)
    }

    pub(super) fn flag(&self, key: &str) -> Option<bool> {
        self.value?.get(key)?.as_bool()
    }
}

pub(super) enum Relax {
    Anywhere,
    SameKinds,
    Nothing,
}

pub(super) const NARROW: &str = "Narrow with files(...) or where({attrs}).";

#[derive(Clone, Copy)]
pub(super) enum Resolution {
    Check,
    FromInput,
    ImportSites,
    Preserve,
    Other,
}

#[derive(Clone, Copy)]
pub(super) enum Scope<'s> {
    Selected,
    ExtensionLink {
        role: Option<&'s str>,
    },
    Extensions(&'static str),
    Paths {
        globs: Option<&'s [String]>,
        provider: Option<&'static str>,
    },
    Reached {
        alias: &'s str,
    },
    IncludePrevious(&'static str),
    OpeningProvider(&'static str),
}

pub(super) struct Policy<'s> {
    pub(super) files_only: bool,
    pub(super) relax: Relax,
    pub(super) hint: &'static str,
    pub(super) resolution: Resolution,
    pub(super) providers: Option<Vec<&'static str>>,
    pub(super) scope: Scope<'s>,
    pub(super) reverse: bool,
}

/// An array index in JavaScript's property order.
pub(super) fn property_index(key: &str) -> Option<u32> {
    key.parse::<u32>()
        .ok()
        .filter(|index| *index != u32::MAX && index.to_string() == key)
}

/// The keys of an object in the order JavaScript lists them.
pub(super) fn property_order<'a>(keys: impl Iterator<Item = &'a String>) -> Vec<&'a String> {
    let mut keys: Vec<&String> = keys.collect();
    keys.sort_by_key(|key| property_index(key).map_or((true, 0), |index| (false, index)));
    keys
}

/// `JSON.stringify`.
pub(super) fn stringify(value: &Value) -> String {
    match value {
        Value::Number(number) => number.as_f64().map_or_else(
            || number.to_string(),
            |number| ryu_js::Buffer::new().format(number).to_string(),
        ),
        Value::Array(items) => {
            let items: Vec<String> = items.iter().map(stringify).collect();
            format!("[{}]", items.join(","))
        }
        Value::Object(fields) => {
            let fields: Vec<String> = property_order(fields.keys())
                .into_iter()
                .map(|key| {
                    format!(
                        "{}:{}",
                        stringify(&Value::String(key.clone())),
                        stringify(&fields[key])
                    )
                })
                .collect();
            format!("{{{}}}", fields.join(","))
        }
        other => other.to_string(),
    }
}

/// JavaScript's `trim()` leaves nothing.
pub(super) fn is_blank(text: &str) -> bool {
    text.chars().all(is_js_space)
}

#[derive(Clone, Copy)]
pub(super) enum Kind {
    Text,
    Flag,
    OneOf(&'static [&'static str]),
    Scalars,
    Numbers,
    Shape(&'static [(&'static str, Kind)]),
}

impl Kind {
    pub(super) fn accepts(self, value: &Value) -> bool {
        match self {
            Kind::Text => value.is_string(),
            Kind::Flag => value.is_boolean(),
            Kind::OneOf(options) => value.as_str().is_some_and(|text| options.contains(&text)),
            Kind::Scalars => value.as_object().is_some_and(|fields| {
                fields
                    .values()
                    .all(|item| item.is_string() || item.is_number() || item.is_boolean())
            }),
            Kind::Numbers => value
                .as_object()
                .is_some_and(|fields| fields.values().all(Value::is_number)),
            Kind::Shape(shape) => value.as_object().is_some_and(|fields| {
                fields.iter().all(|(key, field)| {
                    shape
                        .iter()
                        .any(|(name, kind)| name == key && kind.accepts(field))
                })
            }),
        }
    }
}

pub(super) const RELATION_KINDS: &[&str] = &[
    "calls",
    "jsx",
    "entry-module",
    "exposes",
    "style-origin",
    "imports",
    "re-exports",
    "extension-link",
];

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum First {
    Only,
    Never,
    Any,
}

/// Sorted keys, so equal queries read equally.
pub(super) fn canonical(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(canonical).collect()),
        Value::Object(fields) => {
            let mut keys: Vec<&String> = fields.keys().collect();
            keys.sort_by(|a, b| utf16_cmp(a, b));
            let sorted: Map<String, Value> = keys
                .into_iter()
                .map(|key| (key.clone(), canonical(&fields[key])))
                .collect();
            Value::Object(sorted)
        }
        other => other.clone(),
    }
}

/// `globRegex`, refusing what it throws on.
pub(super) fn glob(pattern: &str) -> Result<Regex, QueryError> {
    source_glob(pattern)
        .ok_or_else(|| QueryError::new("error", format!("Invalid source glob: {pattern}")))
}

pub(super) fn attr<'v>(attrs: &'v Option<Value>, key: &str) -> Option<&'v Value> {
    attrs.as_ref()?.get(key)
}

pub(super) fn names_only_types(relation: &EngineRelation) -> bool {
    attr(&relation.attrs, "typeOnly") == Some(&Value::Bool(true))
}

pub(super) fn matches_role(relation: &EngineRelation, role: Option<&str>) -> bool {
    role.is_none_or(|role| attr(&relation.attrs, "role").and_then(Value::as_str) == Some(role))
}
