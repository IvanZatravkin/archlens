use crate::summaries::facts::collapse_spaces;
use crate::summaries::facts::short_path_in_dir;
use crate::summaries::model::*;
use archlens_core::js::{is_js_space, js_trim, utf16_len, utf16_slice};

use super::tests_line::format_module_tests_line;
use super::{ModulePreset, rest_suffix, ticked, truncate_sig, within_budget, wrap_block};

fn truncate_role(role: &str, max_len: usize) -> String {
    let collapsed = collapse_spaces(role);
    let clean = js_trim(&collapsed);
    if utf16_len(clean) <= max_len {
        return clean.to_string();
    }
    let limit = max_len.saturating_sub(1).max(1);
    let mut cut = utf16_slice(clean, 0, Some(limit as isize));
    if let Some(space) = cut.rfind(' ')
        && utf16_len(&cut[..space]) as f64 > (limit as f64 * 0.55).floor()
    {
        cut.truncate(space);
    }
    let mut cut = cut
        .trim_end_matches(|c| matches!(c, ',' | ';' | ':') || is_js_space(c))
        .to_string();
    if cut.matches('`').count() % 2 == 1 {
        cut.push('`');
    }
    cut.push('…');
    cut
}

const fn preset(v: [usize; 14], compact_tests: bool) -> ModulePreset {
    let [
        max_files,
        role_len,
        max_entries,
        max_sig_exps,
        max_name_exps,
        max_deps,
        max_dep_symbols,
        max_used_by,
        max_ext_pkgs,
        max_reuse,
        max_reuse_sig,
        max_widely,
        sig_len,
        max_tests,
    ] = v;
    ModulePreset {
        max_files,
        role_len,
        max_entries,
        max_sig_exps,
        max_name_exps,
        max_deps,
        max_dep_symbols,
        max_used_by,
        max_ext_pkgs,
        max_reuse,
        max_reuse_sig,
        max_widely,
        sig_len,
        max_tests,
        compact_tests,
    }
}

const ALL: usize = usize::MAX;

/// Fullest first. Columns are the fields of `ModulePreset` in order.
const MODULE_PRESETS: [ModulePreset; 12] = [
    preset([12, 120, 2, 2, 20, 3, 4, 2, 3, 6, 2, 10, 28, ALL], false),
    preset([10, 100, 2, 1, 10, 2, 4, 2, 2, 4, 1, 6, 26, 12], true),
    preset([8, 88, 1, 1, 8, 2, 4, 2, 2, 2, 0, 4, 26, 8], true),
    preset([7, 76, 1, 1, 8, 2, 3, 2, 1, 0, 0, 2, 22, 6], true),
    preset([6, 72, 1, 0, 8, 2, 2, 2, 1, 0, 0, 0, 18, 5], true),
    preset([5, 64, 1, 0, 6, 2, 2, 1, 1, 0, 0, 0, 18, 4], true),
    preset([4, 60, 1, 0, 5, 2, 0, 1, 1, 0, 0, 0, 16, 4], true),
    preset([4, 52, 1, 0, 4, 1, 0, 1, 0, 0, 0, 0, 16, 3], true),
    preset([3, 48, 1, 0, 3, 1, 0, 1, 0, 0, 0, 0, 16, 2], true),
    preset([2, 44, 0, 0, 2, 1, 0, 1, 0, 0, 0, 0, 16, 2], true),
    preset([2, 40, 0, 0, 2, 1, 0, 1, 0, 0, 0, 0, 16, 1], true),
    preset([0, 40, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 16, 1], true),
];

/// A truthy string: present and not empty.
fn filled(value: &Option<String>) -> Option<&str> {
    value.as_deref().filter(|v| !v.is_empty())
}

fn append_entry_points(lines: &mut Vec<String>, m: &ModuleSummaryFacts, p: &ModulePreset) {
    if !m.entry_points.is_empty() && p.max_entries > 0 {
        let items: Vec<String> = m
            .entry_points
            .iter()
            .take(p.max_entries)
            .map(|ep| {
                if ep.reason == "CLI" {
                    format!("`{}`", ep.label)
                } else {
                    format!("`{}` ({})", ep.label, ep.reason)
                }
            })
            .collect();
        lines.push(format!("- **Entry points**: {}", items.join(", ")));
    }
}

fn append_files(lines: &mut Vec<String>, m: &ModuleSummaryFacts, p: &ModulePreset) {
    if !m.files.is_empty() && p.max_files > 0 {
        let shown = &m.files[..p.max_files.min(m.files.len())];
        let rem = m.files.len() - shown.len();
        let summary_prefix = if rem > 0 {
            format!(
                "- **Files** ({}; top {} by callers/exports/lines, +{rem} omitted)",
                m.files.len(),
                shown.len()
            )
        } else {
            format!("- **Files** ({})", m.files.len())
        };
        let with_role: Vec<(&SummaryFileFact, &str)> = shown
            .iter()
            .filter_map(|f| Some((f, filled(&f.role)?)))
            .collect();
        let without_role = shown
            .iter()
            .filter(|f| filled(&f.role).is_none())
            .map(|f| format!("`{}`", short_path_in_dir(&f.file, &m.physical_dir)))
            .collect::<Vec<_>>();
        if with_role.is_empty() {
            lines.push(format!("{summary_prefix}: {}", without_role.join(", ")));
        } else {
            lines.push(format!("{summary_prefix}:"));
            for (f, role) in with_role {
                lines.push(format!(
                    "  - `{}`: {}",
                    short_path_in_dir(&f.file, &m.physical_dir),
                    truncate_role(role, p.role_len)
                ));
            }
            if !without_role.is_empty() {
                lines.push(format!("  - Other: {}", without_role.join(", ")));
            }
        }
    }
}

fn append_exports(lines: &mut Vec<String>, m: &ModuleSummaryFacts, p: &ModulePreset) {
    if !m.exports.is_empty() && (p.max_sig_exps > 0 || p.max_name_exps > 0) {
        let format_export = |ex: &SummaryExportFact, with_sig: bool| {
            let file_part = filled(&ex.file)
                .map(|file| format!(" (`{}`)", short_path_in_dir(file, &m.physical_dir)))
                .unwrap_or_default();
            let sig_part = filled(&ex.sig)
                .filter(|_| with_sig)
                .map(|sig| format!(" `{}`", truncate_sig(sig, p.sig_len)))
                .unwrap_or_default();
            format!("`{}`{file_part}{sig_part}", ex.name)
        };
        let split = p.max_sig_exps.min(m.exports.len());
        let (with_sigs, rest) = m.exports.split_at(split);
        let mut parts: Vec<String> = with_sigs.iter().map(|ex| format_export(ex, true)).collect();
        parts.extend(
            rest.iter()
                .take(p.max_name_exps)
                .map(|ex| format_export(ex, false)),
        );
        let rem = rest.len().saturating_sub(p.max_name_exps);
        let label = if rem > 0 {
            format!("{}; top {} by callers/kind", m.exports.len(), parts.len())
        } else {
            m.exports.len().to_string()
        };
        lines.push(format!(
            "- **Exports** ({label}): {}{}",
            parts.join(", "),
            rest_suffix(rem)
        ));
    }
}

fn append_dependencies(lines: &mut Vec<String>, m: &ModuleSummaryFacts, p: &ModulePreset) {
    let mut dep_parts: Vec<String> = Vec::new();
    if m.fan_out_m > 0 && p.max_deps > 0 {
        let shown: Vec<String> = m
            .depends_on
            .iter()
            .take(p.max_deps)
            .map(|d| {
                let symbols = d
                    .symbols
                    .as_ref()
                    .filter(|s| !s.is_empty() && p.max_dep_symbols > 0)
                    .map(|s| format!(": {}", ticked(s.iter().take(p.max_dep_symbols))))
                    .unwrap_or_default();
                format!("`{}` ({}e{symbols})", d.physical_dir, d.total)
            })
            .collect();
        let rest = m.depends_on.len() - shown.len();
        dep_parts.push(shown.join(", ") + &rest_suffix(rest));
    }
    if !m.ext_packages.is_empty() && p.max_ext_pkgs > 0 {
        let shown = ticked(
            m.ext_packages
                .iter()
                .take(p.max_ext_pkgs)
                .map(|pk| &pk.name),
        );
        let rest = m.ext_packages.len().saturating_sub(p.max_ext_pkgs);
        dep_parts.push(format!("ext: {shown}{}", rest_suffix(rest)));
    }
    if !dep_parts.is_empty() {
        lines.push(format!("- **Depends on**: {}", dep_parts.join("; ")));
    }
}

fn append_dependents(lines: &mut Vec<String>, m: &ModuleSummaryFacts, p: &ModulePreset) {
    if m.fan_in_m > 0 && p.max_used_by > 0 {
        let shown: Vec<String> = m
            .depended_on_by
            .iter()
            .take(p.max_used_by)
            .map(|d| format!("`{}` ({}e)", d.physical_dir, d.total))
            .collect();
        let rest = m.depended_on_by.len() - shown.len();
        lines.push(format!(
            "- **Depended on by**: {}{}",
            shown.join(", "),
            rest_suffix(rest)
        ));
    }
}

fn append_widely_used(lines: &mut Vec<String>, m: &ModuleSummaryFacts, p: &ModulePreset) {
    if !m.widely_used.is_empty() && p.max_widely > 0 {
        let items: Vec<String> = m
            .widely_used
            .iter()
            .take(p.max_widely)
            .map(|w| {
                let loc = match filled(&w.file) {
                    Some(file) => short_path_in_dir(file, &m.physical_dir),
                    None => w.physical_dir.clone(),
                };
                format!("`{}` (`{loc}`)", w.name)
            })
            .collect();
        lines.push(format!("- **Widely used**: {}", items.join(", ")));
    }
}

fn append_reusable_helpers(lines: &mut Vec<String>, m: &ModuleSummaryFacts, p: &ModulePreset) {
    if p.max_reuse > 0 && !m.reusable_helpers.is_empty() {
        let items: Vec<String> = m
            .reusable_helpers
            .iter()
            .take(p.max_reuse)
            .enumerate()
            .map(|(i, h)| {
                let sig = if i < p.max_reuse_sig && !h.sig.is_empty() && h.kind != "class" {
                    format!(" `{}`", truncate_sig(&h.sig, 22))
                } else {
                    String::new()
                };
                format!("`{}`{sig} (`{}:{}`)", h.name, h.file, h.line)
            })
            .collect();
        lines.push(format!("- **Reusable helpers**: {}", items.join("; ")));
    }
}

fn render_module_with_preset(
    sha12: Option<&str>,
    m: &ModuleSummaryFacts,
    p: &ModulePreset,
    layout: SummariesLayout,
) -> String {
    let mut lines = vec![
        format!(
            "Module `{}` (`{}`): {} files, {}L; fan-in {}m/{}e, fan-out {}m/{}e.",
            m.module,
            m.physical_dir,
            m.files_count,
            m.lines,
            m.fan_in_m,
            m.fan_in_e,
            m.fan_out_m,
            m.fan_out_e,
        ),
        String::new(),
    ];
    append_entry_points(&mut lines, m, p);
    append_files(&mut lines, m, p);
    append_exports(&mut lines, m, p);
    append_dependencies(&mut lines, m, p);
    append_dependents(&mut lines, m, p);
    append_widely_used(&mut lines, m, p);
    append_reusable_helpers(&mut lines, m, p);
    if m.tests.is_empty() {
        lines.push("- **Tests**: none captured".to_string());
    } else {
        lines.push(format_module_tests_line(&m.tests, p));
    }
    wrap_block(sha12, &lines, layout)
}

pub(super) fn render_module(
    facts: &SummariesFacts,
    m: &ModuleSummaryFacts,
    layout: SummariesLayout,
) -> String {
    let mut fallback = String::new();
    for preset in &MODULE_PRESETS {
        fallback = render_module_with_preset(facts.sha12.as_deref(), m, preset, layout);
        if within_budget(&fallback, facts.max_tokens, facts.max_bytes) {
            break;
        }
    }
    fallback
}
