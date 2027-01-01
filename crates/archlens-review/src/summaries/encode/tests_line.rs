use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use archlens_core::js::{utf16_len, utf16_slice};
use regex::Regex;

use super::{ModulePreset, rest_suffix, ticked};
use crate::summaries::model::TestCommandFact;

/// Matched against the ASCII-lowercased file name, which keeps byte offsets.
static STEM_GROUP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([a-z0-9]+)-[^/]+?(\.(?:test|spec|e2e|pw)\.[a-z0-9]+|\.[^./]+)$")
        .expect("a valid pattern")
});

struct ParsedTest<'a> {
    cmd_prefix: Option<String>,
    dir: &'a str,
    stem_prefix: &'a str,
    ext: &'a str,
    group_key: Option<String>,
}

fn parse_test<'a>(t: &'a TestCommandFact, common_prefix: Option<&str>) -> ParsedTest<'a> {
    let cmd_prefix = if common_prefix.is_some() {
        Some(String::new())
    } else if t.command.ends_with(&format!(" {}", t.file)) {
        let drop = utf16_len(&t.file) as isize + 1;
        Some(utf16_slice(&t.command, 0, Some(-drop)))
    } else {
        None
    };
    let (dir, base) = t.file.rsplit_once('/').unwrap_or(("", &t.file));
    let lower = base.to_ascii_lowercase();
    let found = STEM_GROUP.captures(&lower).map(|c| {
        let part = |i: usize| c.get(i).map_or("", |m| &base[m.range()]);
        (part(1), part(2))
    });
    let group_key = match (&cmd_prefix, found) {
        (Some(prefix), Some((stem, ext))) => Some(format!("{prefix}\0{dir}\0{stem}\0{ext}")),
        _ => None,
    };
    let (stem_prefix, ext) = found.unwrap_or_default();
    ParsedTest {
        cmd_prefix,
        dir,
        stem_prefix,
        ext,
        group_key,
    }
}

struct CompactTestItem {
    rendered: String,
    count: usize,
    own: bool,
    order: usize,
}

pub(super) fn format_module_tests_line(tests: &[TestCommandFact], p: &ModulePreset) -> String {
    let first = &tests[0];
    if tests.len() == 1 {
        return format!("- **Tests**: `{}`", first.command);
    }
    let common_prefix = first
        .command
        .strip_suffix(&format!(" {}", first.file))
        .filter(|prefix| {
            !prefix.is_empty()
                && tests
                    .iter()
                    .all(|t| t.command == format!("{prefix} {}", t.file))
        });

    if !p.compact_tests {
        return match common_prefix {
            Some(prefix) => format!(
                "- **Tests** (`{prefix}`): {}",
                ticked(tests.iter().map(|t| &t.file))
            ),
            None => format!("- **Tests**: {}", ticked(tests.iter().map(|t| &t.command))),
        };
    }

    let parsed: Vec<ParsedTest> = tests.iter().map(|t| parse_test(t, common_prefix)).collect();
    let mut groups: HashMap<&str, (usize, bool)> = HashMap::new();
    for (meta, t) in parsed.iter().zip(tests) {
        if let Some(key) = &meta.group_key {
            let group = groups.entry(key).or_default();
            group.0 += 1;
            group.1 |= t.own;
        }
    }

    let mut items: Vec<CompactTestItem> = Vec::new();
    let mut seen_groups: HashSet<&str> = HashSet::new();
    for (order, (t, meta)) in tests.iter().zip(&parsed).enumerate() {
        let group = meta
            .group_key
            .as_deref()
            .and_then(|key| Some((key, *groups.get(key)?)))
            .filter(|(_, (count, _))| *count >= 2);
        if let Some((key, (count, own))) = group {
            if !seen_groups.insert(key) {
                continue;
            }
            let dir = if meta.dir.is_empty() {
                String::new()
            } else {
                format!("{}/", meta.dir)
            };
            let pattern = format!("{dir}{}-*{}", meta.stem_prefix, meta.ext);
            let label = match meta.cmd_prefix.as_deref() {
                Some(cmd) if common_prefix.is_none() && !cmd.is_empty() => {
                    format!("{cmd} {pattern}")
                }
                _ => pattern,
            };
            items.push(CompactTestItem {
                rendered: format!("`{label}` ({count})"),
                count,
                own,
                order,
            });
        } else {
            let label = if common_prefix.is_some() {
                &t.file
            } else {
                &t.command
            };
            items.push(CompactTestItem {
                rendered: format!("`{label}`"),
                count: 1,
                own: t.own,
                order,
            });
        }
    }

    let grouped = |item: &CompactTestItem| if item.count > 1 { item.count } else { 0 };
    items.sort_by(|a, b| {
        (!a.own)
            .cmp(&!b.own)
            .then_with(|| grouped(b).cmp(&grouped(a)))
            .then_with(|| a.order.cmp(&b.order))
    });

    let shown = &items[..p.max_tests.max(1).min(items.len())];
    let shown_count: usize = shown.iter().map(|item| item.count).sum();
    let rem = tests.len() - shown_count;
    let has_compacted = rem > 0 || items.iter().any(|item| item.count > 1);
    let rendered: Vec<&str> = shown.iter().map(|item| item.rendered.as_str()).collect();
    let body = format!("{}{}", rendered.join(", "), rest_suffix(rem));
    let total = tests.len();

    match (common_prefix, has_compacted) {
        (Some(prefix), true) => format!("- **Tests** (`{prefix}`, {total}): {body}"),
        (Some(prefix), false) => format!("- **Tests** (`{prefix}`): {body}"),
        (None, true) => format!("- **Tests** ({total}): {body}"),
        (None, false) => format!("- **Tests**: {body}"),
    }
}
