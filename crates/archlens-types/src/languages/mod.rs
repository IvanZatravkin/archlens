//! @feature native-rust-engine-port
//! Languages in discovery order. A grammar supplies a syntax table and an optional
//! syntactic resolver can also explain why a call target is ambiguous.

// @topic source-classification
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Collector {
    TypeScript,
    Rust,
    Wgsl,
    Yaml,
    TreeSitter,
    None,
}

#[derive(Clone, Copy, Debug)]
enum Anchors {
    Compiler {
        declarations: &'static [&'static str],
    },
    Native,
    Symbols,
    Declarations,
    None,
}

#[derive(Clone, Copy, Debug)]
enum Facts {
    Artifact,
    PrimarySuffix,
    Note(&'static str),
}

struct Spec {
    display_name: &'static str,
    extensions: &'static [&'static str],
    collector: Collector,
    anchors: Anchors,
    case_sensitive: bool,
    exports: bool,
    facts: Facts,
}

impl Spec {
    const fn uncollected(
        display_name: &'static str,
        extensions: &'static [&'static str],
        facts_note: Option<&'static str>,
    ) -> Self {
        Self {
            display_name,
            extensions,
            collector: Collector::None,
            anchors: Anchors::None,
            case_sensitive: false,
            exports: false,
            facts: match facts_note {
                Some(note) => Facts::Note(note),
                None => Facts::Artifact,
            },
        }
    }
}

struct Flags {
    package_prefix: bool,
    bare_calls_ambiguous: bool,
}

// @topic source-classification
#[derive(Clone, Copy, Debug)]
pub struct LanguageEntry {
    pub language: Language,
    pub id: &'static str,
    pub display_name: &'static str,
    pub collector: Collector,
    /// Without the leading dot.
    pub extensions: &'static [&'static str],
    pub tree_sitter: Option<TreeSitterLanguage>,
    pub syntactic: Option<SyntacticLanguage>,
    facts: Facts,
    anchors: Anchors,
    case_sensitive: bool,
    exports: bool,
}

impl LanguageEntry {
    pub fn supports_anchors(&self) -> bool {
        !matches!(self.anchors, Anchors::None)
    }

    pub fn supports_exports(&self) -> bool {
        self.exports
    }

    pub fn has_package_prefix(&self) -> bool {
        self.tree_sitter
            .is_some_and(|language| language.flags().package_prefix)
    }

    pub fn bare_calls_ambiguous(&self) -> bool {
        self.tree_sitter
            .is_some_and(|language| language.flags().bare_calls_ambiguous)
    }

    /// Only declaration anchors are meaningful for YAML.
    pub fn declaration_only(&self) -> bool {
        matches!(self.anchors, Anchors::Declarations)
    }

    /// Some anchor checks require the exact primary suffix, even for a dotfile.
    fn has_primary_suffix(&self, file: &str) -> bool {
        file.rsplit_once('.')
            .is_some_and(|(_, ext)| ext == self.extensions[0])
    }

    /// The entry's `sourceGlobs`.
    pub fn source_globs(&self) -> Vec<String> {
        match self.extensions {
            [only] => vec![format!("**/*.{only}")],
            many => vec![format!("**/*.{{{}}}", many.join(","))],
        }
    }
}

mod c;
mod cpp;
mod csharp;
mod dart;
mod elixir;
mod go;
mod haskell;
mod java;
mod kotlin;
mod lua;
mod ocaml;
mod perl;
mod php;
mod python;
mod r;
mod ruby;
mod rust;
mod scala;
mod shell;
mod sql;
mod swift;
mod typescript;
mod wgsl;
mod yaml;
mod zig;

macro_rules! languages {
    ($($module:ident $variant:ident $(($table:ident))? $(=> $dispatch:ident)?,)+) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
        pub enum Language {
            $($variant,)+
        }

        impl Language {
            pub const fn entry(self) -> &'static LanguageEntry {
                &REGISTRY[self as usize]
            }

            const fn definition(self) -> LanguageEntry {
                match self {
                    $(Self::$variant => {
                        let spec = $module::SPEC;
                        let tree_sitter = languages!(@tree $variant $($table)?);
                        assert!(
                            matches!(spec.collector, Collector::TreeSitter) == tree_sitter.is_some(),
                            concat!(stringify!($module), ": tree-sitter collectors must register a table")
                        );
                        LanguageEntry {
                            language: self,
                            id: stringify!($module),
                            display_name: spec.display_name,
                            extensions: spec.extensions,
                            collector: spec.collector,
                            anchors: spec.anchors,
                            case_sensitive: spec.case_sensitive,
                            exports: spec.exports,
                            facts: spec.facts,
                            tree_sitter,
                            syntactic: languages!(@resolver $variant $($dispatch)?),
                        }
                    },)+
                }
            }
        }

        const REGISTRY: &[LanguageEntry] = &[$(Language::$variant.definition(),)+];

        pub fn language_by_id(id: &str) -> Option<&'static LanguageEntry> {
            match id {
                $(stringify!($module) => Some(Language::$variant.entry()),)+
                _ => None,
            }
        }

        languages!(@tables $($($module $variant $table,)?)+);
        languages!(@resolvers $($($module $variant $dispatch,)?)+);
    };
    (@tree $variant:ident $table:ident) => { Some(TreeSitterLanguage::$variant) };
    (@tree $variant:ident) => { None };
    (@resolver $variant:ident $dispatch:ident) => { Some(SyntacticLanguage::$variant) };
    (@resolver $variant:ident) => { None };
    (@tables $($module:ident $variant:ident $table:ident,)+) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
        pub enum TreeSitterLanguage {
            $($variant,)+
        }

        impl TreeSitterLanguage {
            pub fn entry(self) -> &'static LanguageEntry {
                match self {
                    $(Self::$variant => Language::$variant.entry(),)+
                }
            }

            fn flags(self) -> &'static Flags {
                match self {
                    $(Self::$variant => &$module::$table,)+
                }
            }
        }
    };
    (@resolvers $($module:ident $variant:ident $dispatch:ident,)+) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
        #[serde(rename_all = "lowercase")]
        pub enum SyntacticLanguage {
            $($variant,)+
        }

        impl SyntacticLanguage {
            pub const ALL: &'static [Self] = &[$(Self::$variant,)+];

            pub fn as_str(self) -> &'static str {
                match self {
                    $(Self::$variant => stringify!($module),)+
                }
            }

            pub fn label(self) -> &'static str {
                match self {
                    $(Self::$variant => $module::SPEC.display_name,)+
                }
            }

            pub fn from_name(text: &str) -> Option<Self> {
                language_by_id(text)?.syntactic
            }

            pub fn dispatch_limit(self) -> &'static str {
                match self {
                    $(Self::$variant => $module::$dispatch,)+
                }
            }
        }
    };
}

/// Supply the language registry in discovery order to a local expansion.
#[macro_export]
macro_rules! with_languages {
    ($emit:ident) => {
        $emit! {
            typescript TypeScript,
            rust Rust => DISPATCH,
            wgsl Wgsl,
            yaml Yaml,
            python Python(TABLE) => DISPATCH,
            go Go(TABLE),
            ruby Ruby(TABLE),
            c C,
            cpp Cpp,
            csharp CSharp,
            java Java,
            kotlin Kotlin,
            swift Swift,
            php Php,
            shell Shell,
            sql Sql,
            lua Lua,
            elixir Elixir,
            zig Zig,
            scala Scala,
            dart Dart,
            haskell Haskell,
            ocaml OCaml,
            perl Perl,
            r R,
        }
    };
}

crate::with_languages!(languages);

pub const COMPILER_PROVIDER: &str = Language::TypeScript.entry().id;

// @topic source-classification
/// Native symbol anchors and file queries can skip the compiler for exact primary suffixes.
pub fn native_anchor_collector(path: &str) -> Option<Collector> {
    REGISTRY
        .iter()
        .find(|entry| matches!(entry.anchors, Anchors::Native) && entry.has_primary_suffix(path))
        .map(|entry| entry.collector)
}

// @topic source-classification
/// A changed file keeps its artifact category unless its language supplies one.
pub fn facts_language(path: &str) -> Option<(&'static str, Option<&'static str>)> {
    if let Some(entry) = language_for_path(path)
        && let Facts::Note(note) = entry.facts
    {
        return Some((entry.id, Some(note)));
    }
    REGISTRY
        .iter()
        .find(|entry| matches!(entry.facts, Facts::PrimarySuffix) && entry.has_primary_suffix(path))
        .map(|entry| (entry.id, None))
}

// @topic source-classification
pub fn is_declaration_file(path: &str) -> bool {
    matches!(Language::TypeScript.entry().anchors, Anchors::Compiler { declarations }
        if declarations.iter().any(|suffix| path.ends_with(suffix)))
}

// @topic source-classification
/// Environment files (`.env`, `.env.*`, `.envrc`, `*.env`) hold secrets, so captures list them and never
/// keep their contents. The templates `.env.example`, `.env.sample` and `.env.template` stay readable.
pub fn is_secret_env_file(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path).to_ascii_lowercase();
    (name.ends_with(".env") || name == ".envrc" || name.starts_with(".env."))
        && ![".example", ".sample", ".template"]
            .iter()
            .any(|suffix| name.ends_with(suffix))
}

// @topic source-classification
/// Why an excluded file has no lines to show.
pub fn excluded_reason(path: &str) -> &'static str {
    if is_secret_env_file(path) {
        "contents of .env files are left out"
    } else {
        "excluded by config"
    }
}

// @topic source-classification
pub fn anchor_language(path: &str) -> Option<&'static LanguageEntry> {
    language_for_path(path).filter(|entry| entry.supports_anchors() && !is_declaration_file(path))
}

// @topic source-classification
pub fn is_compiler_source(path: &str) -> bool {
    anchor_language(path).is_some_and(|entry| matches!(entry.anchors, Anchors::Compiler { .. }))
}

// @topic source-classification
/// `LANGUAGE_REGISTRY`, in its order.
pub fn language_registry() -> &'static [LanguageEntry] {
    REGISTRY
}

// @topic source-classification
/// Node's `path.posix.extname`, without the dot.
pub fn extension_of(path: &str) -> &str {
    let name = path.rsplit('/').next().unwrap_or_default();
    match name.rfind('.') {
        Some(dot) if dot > 0 && name != ".." => &name[dot + 1..],
        _ => "",
    }
}

fn by_extension(extension: &str) -> Option<&'static LanguageEntry> {
    REGISTRY
        .iter()
        .find(|entry| entry.extensions.contains(&extension))
}

// @topic source-classification
pub fn language_for_path(path: &str) -> Option<&'static LanguageEntry> {
    let extension = extension_of(path);
    if extension.is_empty() {
        return None;
    }
    // Only TypeScript requires its extensions in exact case.
    by_extension(extension)
        .or_else(|| by_extension(&extension.to_lowercase()).filter(|entry| !entry.case_sensitive))
}

// @topic source-classification
/// Whether a source glob matches this lower-case extension in either case: all registered ones but
/// TypeScript's.
pub fn ignores_case(extension: &str) -> bool {
    by_extension(extension).is_some_and(|entry| !entry.case_sensitive)
}

// @topic source-classification
pub fn all_source_extensions() -> Vec<&'static str> {
    REGISTRY
        .iter()
        .flat_map(|entry| entry.extensions.iter().copied())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_resolve_to_languages_as_in_arch_engine() {
        let id = |path| language_for_path(path).map(|entry| entry.id);
        assert_eq!(id("a/b.d.mts"), Some("typescript"));
        assert_eq!(id("a/B.TS"), None);
        assert_eq!(id("a/B.RS"), Some("rust"));
        assert_eq!(id("a.yaml/.yml"), None);
        assert_eq!(id("Makefile"), None);
        assert_eq!(
            language_registry()[0].source_globs(),
            ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"]
        );
    }
}
