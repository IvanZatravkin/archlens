//! Mirrors `globSet` of `src/core/util.ts`, which selects paths with minimatch 10.2.6 under the
//! options `nonegate`, `nocomment` and `platform: 'linux'`. Stored reviews name that dialect, so
//! this follows minimatch (BlueOak-1.0.0, <https://blueoakcouncil.org/license/1.0.0>); this file
//! follows its `index.js`. The `globset` crate differs on dot files, extglobs and brace sequences.

mod braces;
mod class;
mod extglob;
#[cfg(test)]
mod tests;

use crate::js::{path_normalize, utf16_len};

use braces::brace_expand;
pub(crate) use extglob::{MAX_NEGATION_COPIES, over_copy_budget};
use extglob::{Parsed, Tree};

/// Bounds how deep the braces of one entry can nest, which keeps their expansion within the stack.
const MAX_PATTERN_BYTES: usize = 4096;
const MAX_GROUPS_ON_THE_CALLER_S_STACK: usize = 64;
const DEEP_PATTERN_STACK_BYTES: usize = 64 << 20;

/// `minimatch/<version>` is the version `package.json` pins; a test holds the two together.
pub const GLOB_SET_IDENTITY: &str =
    "minimatch/10.2.6;nonegate;nocomment;linux;veto/1;posix-normalize/1";

// @topic glob-matching
/// An entry of a list that cannot be used, as written.
#[derive(Debug, PartialEq, Eq)]
pub struct RefusedPattern {
    pub pattern: String,
    pub reason: String,
}

impl std::fmt::Display for RefusedPattern {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Path pattern {}: {}", self.pattern, self.reason)
    }
}

impl From<RefusedPattern> for String {
    fn from(refused: RefusedPattern) -> Self {
        refused.to_string()
    }
}

// @topic glob-matching
/// A list of path patterns; a `!` entry vetoes every include, in any order.
#[derive(Debug)]
pub struct GlobSet {
    includes: Vec<Pattern>,
    excludes: Vec<Pattern>,
}

impl GlobSet {
    /// Fails, naming the pattern, where a regular expression cannot be built or compiled, or the
    /// pattern is too long, would grow beyond the size limit or would not be fully expanded.
    pub fn new(patterns: &[String]) -> Result<Self, RefusedPattern> {
        Self::compile(patterns, None)
    }

    /// As `new`, but the entries take their copies from one budget, which other lists may share.
    pub(crate) fn within(patterns: &[String], copies: &mut usize) -> Result<Self, RefusedPattern> {
        Self::compile(patterns, Some(copies))
    }

    fn compile(
        patterns: &[String],
        mut shared: Option<&mut usize>,
    ) -> Result<Self, RefusedPattern> {
        let mut set = GlobSet {
            includes: Vec::new(),
            excludes: Vec::new(),
        };
        for pattern in patterns {
            let (list, body) = match pattern.strip_prefix('!') {
                Some(veto) => (&mut set.excludes, veto),
                None => (&mut set.includes, pattern.as_str()),
            };
            let refused = |reason: String| RefusedPattern {
                pattern: pattern.clone(),
                reason,
            };
            if body.len() > MAX_PATTERN_BYTES {
                return Err(refused(format!(
                    "it is longer than {MAX_PATTERN_BYTES} bytes"
                )));
            }
            let mut own = MAX_NEGATION_COPIES;
            let copies = shared.as_deref_mut().unwrap_or(&mut own);
            let body = path_normalize(body);
            let compiled =
                on_enough_stack(&body, || Pattern::new(&body, copies)).map_err(refused)?;
            list.push(compiled);
        }
        Ok(set)
    }

    pub fn matches(&self, path: &str) -> bool {
        let file = split_slashes(path);
        self.includes.iter().any(|p| p.matches(&file))
            && !self.excludes.iter().any(|p| p.matches(&file))
    }
}

/// Brace expansion, the extglob tree and the regular expression compiler recurse once per nested
/// group, and a permitted pattern nests about 2,000: more than a 2 MB thread has room for in a debug
/// build. A pattern with many opening brackets is therefore compiled on a stack of its own.
fn on_enough_stack<T: Send>(pattern: &str, work: impl FnOnce() -> T + Send) -> T {
    if pattern.matches(['{', '(']).count() <= MAX_GROUPS_ON_THE_CALLER_S_STACK {
        return work();
    }
    std::thread::scope(|scope| {
        std::thread::Builder::new()
            .stack_size(DEEP_PATTERN_STACK_BYTES)
            .spawn_scoped(scope, work)
            .expect("start a thread for a deeply nested pattern")
            .join()
            .unwrap_or_else(|panic| std::panic::resume_unwind(panic))
    })
}

/// `split(/\/+/)`: a run of slashes is one separator; a leading or trailing one leaves an empty part.
fn split_slashes(path: &str) -> Vec<&str> {
    let parts: Vec<&str> = path.split('/').collect();
    let last = parts.len() - 1;
    parts
        .into_iter()
        .enumerate()
        .filter(|&(i, part)| i == 0 || i == last || !part.is_empty())
        .map(|(_, part)| part)
        .collect()
}

#[derive(Debug)]
enum Segment {
    Globstar,
    Literal(String),
    Test(Test),
}

#[derive(Debug)]
enum Test {
    /// The shortcuts minimatch takes for common segments instead of its regular expression.
    Star,
    StarSuffix(String),
    Questions {
        length: usize,
        suffix: String,
    },
    StarDotStar,
    DotStar,
    Expression {
        regex: regress::Regex,
        unicode: bool,
    },
}

impl Test {
    fn test(&self, name: &str) -> bool {
        let hidden = name.starts_with('.');
        match self {
            Test::Star => !name.is_empty() && !hidden,
            Test::StarSuffix(suffix) => !hidden && name.ends_with(suffix.as_str()),
            Test::Questions { length, suffix } => {
                utf16_len(name) == *length && !hidden && name.ends_with(suffix.as_str())
            }
            Test::StarDotStar => !hidden && name.contains('.'),
            Test::DotStar => hidden && name != "." && name != "..",
            Test::Expression { regex, unicode } => {
                let units: Vec<u16> = name.encode_utf16().collect();
                if *unicode {
                    regex.find_from_utf16(&units, 0).next().is_some()
                } else {
                    regex.find_from_ucs2(&units, 0).next().is_some()
                }
            }
        }
    }
}

/// One entry of the list: its brace expansions, each split at slashes.
#[derive(Debug)]
struct Pattern(Vec<Vec<Segment>>);

impl Pattern {
    fn new(pattern: &str, copies: &mut usize) -> Result<Self, String> {
        let mut expansions = brace_expand(pattern)?;
        let mut seen = std::collections::HashSet::new();
        expansions.retain(|e| seen.insert(e.clone()));
        let alternatives = expansions.iter().map(|expansion| {
            // `a/**/**` is `a/**`, and `a/..` cancels out.
            let mut parts: Vec<&str> = Vec::new();
            for part in split_slashes(expansion) {
                let previous = parts.last().copied();
                if part == "**" && previous == Some("**") {
                    continue;
                }
                if part == ".." && !matches!(previous, None | Some("" | ".." | "." | "**")) {
                    parts.pop();
                    continue;
                }
                parts.push(part);
            }
            if parts.is_empty() {
                parts.push("");
            }
            parts
                .into_iter()
                .map(|part| segment(part, copies))
                .collect::<Result<_, _>>()
        });
        Ok(Pattern(alternatives.collect::<Result<_, String>>()?))
    }

    fn matches(&self, file: &[&str]) -> bool {
        self.0.iter().any(|pattern| {
            if pattern.iter().any(|s| matches!(s, Segment::Globstar)) {
                match_globstar(file, pattern)
            } else {
                match_run(file, pattern, 0)
            }
        })
    }
}

fn hidden(name: &str) -> bool {
    name.starts_with('.')
}

/// Segment by segment from `file[at]`, to the end of the pattern and of `file`; an empty last part
/// (a trailing slash) may be left over.
fn match_run(file: &[&str], pattern: &[Segment], at: usize) -> bool {
    let (mut fi, mut pi) = (at, 0);
    while fi < file.len() && pi < pattern.len() {
        let hit = match &pattern[pi] {
            Segment::Globstar => false,
            Segment::Literal(literal) => file[fi] == literal,
            Segment::Test(test) => test.test(file[fi]),
        };
        if !hit {
            return false;
        }
        fi += 1;
        pi += 1;
    }
    if pi < pattern.len() {
        false
    } else {
        fi == file.len() || (fi + 1 == file.len() && file[fi].is_empty())
    }
}

fn match_globstar(file: &[&str], pattern: &[Segment]) -> bool {
    let is_star = |s: &Segment| matches!(s, Segment::Globstar);
    let first = pattern.iter().position(is_star).unwrap_or(0);
    let last = pattern.iter().rposition(is_star).unwrap_or(0);
    let (head, tail) = (&pattern[..first], &pattern[last + 1..]);
    if head.len() > file.len() || !match_run(&file[..head.len()], head, 0) {
        return false;
    }
    let start = head.len();
    let mut tail_length = 0;
    if !tail.is_empty() {
        if tail.len() + start > file.len() {
            return false;
        }
        let at = file.len() - tail.len();
        if match_run(file, tail, at) {
            tail_length = tail.len();
        } else {
            if file.last() != Some(&"") || start + tail.len() == file.len() {
                return false;
            }
            if !match_run(file, tail, at - 1) {
                return false;
            }
            tail_length = tail.len() + 1;
        }
    }
    let end = file.len() - tail_length;
    if first == last {
        let between = file.get(start..end).unwrap_or_default();
        return (tail_length > 0 || !between.is_empty()) && !between.iter().any(|f| hidden(f));
    }
    // The runs of segments between globstars, each with the last index it may start at.
    let body: Vec<&[Segment]> = pattern[first + 1..last].split(is_star).collect();
    // minimatch bounds run `j` of `n` by its own length plus that of the first `n - 1 - j` runs,
    // not by what follows it; stored results depend on the same bound.
    let before: Vec<usize> = body
        .iter()
        .scan(0, |sum, run| {
            let earlier = *sum;
            *sum += run.len();
            Some(earlier)
        })
        .collect();
    let sections: Vec<(&[Segment], isize)> = body
        .iter()
        .zip(before.iter().rev())
        .map(|(run, earlier)| (*run, end as isize - (earlier + run.len()) as isize))
        .collect();
    match_sections(file, &sections, start, 0, tail_length > 0) == Some(true)
}

/// `None` ends the search: an earlier globstar cannot do better than the latest one did.
fn match_sections(
    file: &[&str],
    sections: &[(&[Segment], isize)],
    mut at: usize,
    depth: usize,
    mut saw_tail: bool,
) -> Option<bool> {
    let Some(&(run, latest)) = sections.get(depth) else {
        for name in file.get(at..).unwrap_or_default() {
            saw_tail = true;
            if hidden(name) {
                return Some(false);
            }
        }
        return Some(saw_tail);
    };
    while at as isize <= latest {
        let upto = file.len().min(at + run.len());
        // minimatch stops descending after 200 globstars.
        if match_run(&file[..upto], run, at) && depth < 200 {
            let rest = match_sections(file, sections, at + run.len(), depth + 1, saw_tail);
            if rest != Some(false) {
                return rest;
            }
        }
        if file.get(at).is_some_and(|f| hidden(f)) {
            return Some(false);
        }
        at += 1;
    }
    None
}

fn segment(part: &str, copies: &mut usize) -> Result<Segment, String> {
    if part == "**" {
        return Ok(Segment::Globstar);
    }
    if part.is_empty() {
        return Ok(Segment::Literal(String::new()));
    }
    let (source, unicode) = match Tree::parse(part).pattern(copies)? {
        Parsed::Literal(literal) => return Ok(Segment::Literal(literal)),
        Parsed::Expression { source, unicode } => (source, unicode),
    };
    if let Some(shortcut) = shortcut(part) {
        return Ok(Segment::Test(shortcut));
    }
    let anchored = format!("^{source}$");
    let flags = regress::Flags {
        unicode,
        ..regress::Flags::default()
    };
    let source_units: Vec<u32> = if unicode {
        anchored.chars().map(u32::from).collect()
    } else {
        anchored.encode_utf16().map(u32::from).collect()
    };
    let regex = regress::Regex::from_unicode(source_units.into_iter(), flags).map_err(|error| {
        let flag = if unicode { "u" } else { "" };
        format!("Invalid regular expression: /{anchored}/{flag}: {error}")
    })?;
    Ok(Segment::Test(Test::Expression { regex, unicode }))
}

fn shortcut(part: &str) -> Option<Test> {
    let plain = |s: &str| !s.contains(['+', '@', '!', '?', '*', '[', '(']);
    let after_stars = part.trim_start_matches('*');
    if part.starts_with('*') {
        if after_stars.is_empty() {
            return Some(Test::Star);
        }
        if plain(after_stars) {
            return Some(Test::StarSuffix(after_stars.to_string()));
        }
    }
    let after_questions = part.trim_start_matches('?');
    if part.starts_with('?') && plain(after_questions) {
        return Some(Test::Questions {
            length: utf16_len(part),
            suffix: after_questions.to_string(),
        });
    }
    let all_stars = |s: &str| !s.is_empty() && s.bytes().all(|b| b == b'*');
    if part.starts_with('*') && after_stars.strip_prefix('.').is_some_and(all_stars) {
        return Some(Test::StarDotStar);
    }
    part.strip_prefix('.')
        .is_some_and(all_stars)
        .then_some(Test::DotStar)
}

#[cfg(test)]
mod identity_tests {
    use super::GLOB_SET_IDENTITY;

    #[test]
    fn the_identity_names_the_minimatch_version_that_package_json_pins() {
        let manifest: serde_json::Value =
            serde_json::from_str(include_str!("../../../../package.json")).unwrap();
        let version = manifest["dependencies"]["minimatch"].as_str().unwrap();
        assert_eq!(
            GLOB_SET_IDENTITY,
            format!("minimatch/{version};nonegate;nocomment;linux;veto/1;posix-normalize/1")
        );
    }
}
