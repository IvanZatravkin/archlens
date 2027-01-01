//! The 12 compiled grammars, as written by `generate.cjs` from highlight.js 11.10.0.

use serde::Deserialize;
use std::collections::HashMap;
use std::sync::LazyLock;

pub(super) static GRAMMARS: LazyLock<Grammars> = LazyLock::new(|| {
    serde_json::from_str(include_str!("grammars.json")).expect("generated grammar table")
});

#[derive(Deserialize)]
pub(super) struct Grammars {
    pub languages: HashMap<String, Language>,
    pub aliases: HashMap<String, String>,
    /// Regex source, case-insensitive flag, unicode flag.
    pub patterns: Vec<(String, bool, bool)>,
    pub modes: Vec<Mode>,
}

impl Grammars {
    /// The registered name and grammar for a language name or alias.
    pub fn language(&self, name: &str) -> Option<(&str, &Language)> {
        let name = name.to_lowercase();
        let found = self
            .languages
            .get_key_value(&name)
            .or_else(|| self.languages.get_key_value(self.aliases.get(&name)?));
        found.map(|(name, language)| (name.as_str(), language))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Language {
    pub root: usize,
    pub case_insensitive: bool,
    #[serde(default)]
    pub class_name_aliases: HashMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Mode {
    pub scope: Option<String>,
    pub begin_scope: Option<Scopes>,
    pub end_scope: Option<Scopes>,
    /// Word to (scope, relevance).
    pub keywords: Option<HashMap<String, (String, f64)>>,
    pub keyword_pattern: usize,
    pub end: Option<usize>,
    /// Pattern, kind and, for `begin` rules, the mode it opens. In matching order.
    pub rules: Vec<(usize, RuleKind, Option<usize>)>,
    pub starts: Option<usize>,
    pub sub_language: Option<SubLanguage>,
    pub relevance: f64,
    pub before_begin: Option<Callback>,
    pub on_begin: Option<Callback>,
    pub on_end: Option<Callback>,
    #[serde(default)]
    pub ends_parent: bool,
    #[serde(default)]
    pub ends_with_parent: bool,
    #[serde(default)]
    pub skip: bool,
    #[serde(default)]
    pub exclude_begin: bool,
    #[serde(default)]
    pub return_begin: bool,
    #[serde(default)]
    pub exclude_end: bool,
    #[serde(default)]
    pub return_end: bool,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(super) enum RuleKind {
    Begin,
    End,
    Illegal,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Scopes {
    Wrap(String),
    /// Capture group to scope; an empty scope means the group's keywords are highlighted.
    Multi(Vec<(usize, String)>),
}

#[derive(Deserialize)]
#[serde(untagged)]
pub(super) enum SubLanguage {
    One(String),
    Auto(Vec<String>),
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub(super) enum Callback {
    PrecedingDot,
    Shebang,
    KeepBegin,
    SameEnd,
    JsxTag,
}
