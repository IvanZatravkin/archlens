use std::hash::Hash;
use std::sync::LazyLock;

use indexmap::{IndexMap, IndexSet};
use regex::Regex;

pub use archlens_core::js::cmp_ci;
use archlens_core::js::{is_js_space, utf16_len};

/// What `\s` matches in JavaScript, for use inside a character class. Rust's own `\s` differs
/// on U+0085 and U+FEFF.
const S: &str =
    r"\t-\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";

fn pattern(source: &str) -> Regex {
    let expanded = source
        .replace("{S}", &format!("[{S}]"))
        .replace("{NOT_S}", &format!("[^{S}]"))
        .replace("{S_SET}", S);
    Regex::new(&expanded).expect("a valid pattern")
}

macro_rules! patterns {
    ($($vis:vis $name:ident = $source:expr;)*) => {
        $($vis static $name: LazyLock<Regex> = LazyLock::new(|| pattern($source));)*
    };
}

// Where TypeScript ignores case, the pattern is lowercase and runs on the ASCII-lowercased text:
// Rust's case-insensitive matching would also fold characters such as U+017F.
patterns! {
    pub(super) TEST_PATH_RE = r"(^|/)(testing|test_utils|test-utils|__tests__|__mocks__|tests?|fixtures?)/";
    pub(super) EXCLUDED_SECTION_SEGMENT_RE = r"^(?:\.[^\n\r\x{2028}\x{2029}]*|__mocks__|__tests__|tests?|fixtures?)$";
    pub(super) NON_RUNNABLE_TEST_PATH_RE = r"(^|/)(?:fixtures?|__mocks__|test[_-]utils?)(/|$)";
    pub(super) RUNNABLE_TEST_FILE_RE = r"\.(?:test|spec|e2e|pw)\.[^/]+$";
    pub(super) DIRECTIVE_COMMENT_RE = r"^(?:eslint-|oxlint-|prettier-ignore|stylelint-|biome-ignore|istanbul{S}+ignore|v8{S}+ignore|c8{S}+ignore|@ts-|///{S}*<reference|spdx-license-identifier(?-u:\b)|copyright{S}+(?:\(c\)|©|[0-9])|licensed{S}+under(?-u:\b))";
    pub(super) MODULE_TAG_RE = r"^@(?:fileoverview|file|module|packagedocumentation)(?-u:\b){S}*";
    pub(super) ROLE_PREFIX_RE = r"^(?:purpose|role|summary):{S}+";
    pub(super) TAG_LINE_RE = r"^@[a-zA-Z]";
    pub(super) USE_DIRECTIVE_RE = r#"^['"]use{S}+[^'"]+['"]{S}*;?"#;
    pub(super) CHECK_SCRIPT_NAME_RE = r"^(?:format(?::check)?|lint(?::[a-z0-9-]+)?|check(?::[a-z0-9-]+)?|typecheck|test(?::(?:unit|fast|integration))?)$";
    pub(super) COMMENT_RE = r"(?s:/\*.*?\*/)|//[^\n]*";
    pub(super) NAMED_IMPORTS_RE = r"\{([^}]*)\}";
    pub(super) LEADING_TYPE_RE = r"^type{S}+";
    pub(super) AS_RE = r"{S}+as{S}+";
    pub(super) DEFAULT_IMPORT_RE = r"^(?:import|export){S}+(?:type{S}+)?([A-Za-z_$][A-Za-z0-9_$]*){S}*(?:,|{S}+from(?-u:\b))";
    pub(super) EXPORT_RE = r"^export(?-u:\b)";
    pub(super) EXPORT_HEAD_RE = r"^export{S}+(?:type{S}+)?";
    pub(super) NAMESPACE_EXPORT_RE = r"^\*{S}+as{S}+([^{S_SET};]+){S}+from(?-u:\b)";
    pub(super) STAR_EXPORT_RE = r"^\*{S}+from(?-u:\b)";
    pub(super) NAMED_EXPORT_RE = r"^\{((?s:.)*?)\}{S}*from(?-u:\b)";
    pub(super) ALIAS_RE = r#"^(["'][^"']+["']|{NOT_S}+){S}+as{S}+(["'][^"']+["']|{NOT_S}+)$"#;
    pub(super) PLAYWRIGHT_FILE_RE = r"\.e2e\.|\.pw\.|/e2e/";
    pub(super) BUILD_DIR_RE = r"(^|/)(?:dist|build|\.build)/";
    pub(super) SCRIPT_EXTENSION_RE = r"\.[cm]?js$";
    pub(super) PACKAGE_MANAGER_RE = r"^(?:pnpm|npm|yarn|bun)$";
    pub(super) SLUG_SEPARATOR_RE = r"[^A-Za-z0-9._-]+";
    pub(super) SLUG_EDGE_RE = r"^__+|__+$";
}

/// `s.replace(/\s+/g, ' ')`.
pub(crate) fn collapse_spaces(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_space = false;
    for c in s.chars() {
        let space = is_js_space(c);
        if !space {
            out.push(c);
        } else if !in_space {
            out.push(' ');
        }
        in_space = space;
    }
    out
}

/// Removes what an anchored, case-ignoring pattern matches at the start of `text`.
pub(super) fn strip_ignoring_case<'a>(pattern: &Regex, text: &'a str) -> &'a str {
    pattern
        .find(&text.to_ascii_lowercase())
        .map_or(text, |found| &text[found.end()..])
}

pub(super) fn matches_ignoring_case(pattern: &Regex, text: &str) -> bool {
    pattern.is_match(&text.to_ascii_lowercase())
}

pub(super) fn is_revision(revision: &str) -> bool {
    (40..=64).contains(&revision.len()) && revision.bytes().all(|b| b.is_ascii_hexdigit())
}

fn normalize_path(file: &str) -> String {
    let slashed = file.replace('\\', "/");
    match slashed.strip_prefix("./") {
        Some(rest) => rest.to_string(),
        None => slashed,
    }
}

// @topic summary-tree-encoding
pub fn is_excluded_section_path(file_path: &str) -> bool {
    let normalized = normalize_path(file_path);
    let mut segments = normalized.split('/');
    segments.next_back();
    segments.any(|segment| matches_ignoring_case(&EXCLUDED_SECTION_SEGMENT_RE, segment))
}

pub(super) fn is_within(path: &str, dir: &str) -> bool {
    path.strip_prefix(dir)
        .is_some_and(|rest| rest.starts_with('/'))
}

pub(super) fn pkg_root_of<'a>(file_path: &str, roots: &'a [String]) -> &'a str {
    let norm = normalize_path(file_path);
    roots
        .iter()
        .find(|r| norm == **r || is_within(&norm, r))
        .map_or("", String::as_str)
}

// @topic summary-tree-encoding
pub fn physical_dir_of(file: &str, roots: &[String], depth: f64) -> String {
    let norm = normalize_path(file);
    let pkg_root = pkg_root_of(&norm, roots);
    let inner = if pkg_root.is_empty() {
        norm.as_str()
    } else {
        norm.get(pkg_root.len() + 1..).unwrap_or("")
    };
    let has_src = inner.starts_with("src/");
    let rel = if has_src { &inner[4..] } else { inner };
    let mut dirs: Vec<&str> = rel.split('/').collect();
    dirs.pop();
    dirs.truncate(depth as usize);
    let sub = dirs.join("/");
    let parts: Vec<&str> = [pkg_root, if has_src { "src" } else { "" }, sub.as_str()]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect();
    if parts.is_empty() {
        ".".to_string()
    } else {
        parts.join("/")
    }
}

// @topic summary-tree-encoding
pub fn short_path_in_dir(file_path: &str, phys_dir: &str) -> String {
    let norm = normalize_path(file_path);
    if phys_dir != "."
        && let Some(rest) = norm
            .strip_prefix(phys_dir)
            .and_then(|r| r.strip_prefix('/'))
    {
        return rest.to_string();
    }
    norm
}

pub(super) fn jaccard<T: Eq + Hash>(a: &IndexSet<T>, b: &IndexSet<T>) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let inter = a.iter().filter(|x| b.contains(*x)).count();
    if inter == 0 {
        0.0
    } else {
        inter as f64 / (a.len() + b.len() - inter) as f64
    }
}

pub(super) fn extract_package_jsons(files: &IndexMap<String, String>) -> IndexMap<String, String> {
    files
        .iter()
        .filter(|(p, _)| {
            (p.as_str() == "package.json" || p.ends_with("/package.json"))
                && !p.contains("node_modules/")
        })
        .map(|(p, text)| (p.clone(), text.clone()))
        .collect()
}

pub(super) fn sort_roots(roots: &mut [String]) {
    roots.sort_by(|a, b| utf16_len(b).cmp(&utf16_len(a)).then_with(|| cmp_ci(a, b)));
}

pub(super) fn discover_roots(package_jsons: &IndexMap<String, String>) -> Vec<String> {
    let mut roots: Vec<String> = package_jsons
        .keys()
        .filter_map(|p| p.strip_suffix("/package.json"))
        .map(str::to_string)
        .collect();
    sort_roots(&mut roots);
    roots
}
