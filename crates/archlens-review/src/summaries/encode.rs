//! Mirrors `src/summaries/encode.ts`.
//! @feature folder-summary-trees

use crate::summaries::facts::collapse_spaces;
use crate::summaries::model::*;
use archlens_core::js::{js_trim, math_round, number_to_string, utf16_len, utf16_slice};

mod module_text;
mod tests_line;

use module_text::render_module;

// @topic text-truncation
pub fn utf8_bytes(text: &str) -> usize {
    text.len()
}

// @topic text-truncation
pub fn approx_tokens(text: &str) -> f64 {
    math_round(utf8_bytes(text) as f64 / 3.5)
}

// @topic summary-tree-encoding
pub fn wrap_block(sha12: Option<&str>, lines: &[String], layout: SummariesLayout) -> String {
    let rev = sha12.unwrap_or("unpinned");
    let mut out = Vec::with_capacity(lines.len() + 6);
    if layout == SummariesLayout::Flat {
        out.push("<!-- archlens:start -->".to_string());
    }
    out.push(format!("<!-- archlens:rev:{rev} -->"));
    out.push(format!(
        "## ArchLens (generated from code at {rev}; facts, not rules)"
    ));
    out.push(String::new());
    out.extend_from_slice(lines);
    if layout == SummariesLayout::Flat {
        out.push("<!-- archlens:end -->".to_string());
    }
    out.push(String::new());
    out.join("\n")
}

// @topic text-truncation
pub fn truncate_sig(sig: &str, max_len: usize) -> String {
    let collapsed = collapse_spaces(sig).replace('`', "'");
    let clean = js_trim(&collapsed);
    if utf16_len(clean) <= max_len {
        return clean.to_string();
    }
    let end = max_len.saturating_sub(1).max(1);
    format!("{}…", utf16_slice(clean, 0, Some(end as isize)))
}

struct ModulePreset {
    max_files: usize,
    role_len: usize,
    max_entries: usize,
    max_sig_exps: usize,
    max_name_exps: usize,
    max_deps: usize,
    max_dep_symbols: usize,
    max_used_by: usize,
    max_ext_pkgs: usize,
    max_reuse: usize,
    max_reuse_sig: usize,
    max_widely: usize,
    sig_len: usize,
    max_tests: usize,
    compact_tests: bool,
}

fn within_budget(text: &str, max_tokens: f64, max_bytes: f64) -> bool {
    approx_tokens(text) <= max_tokens && utf8_bytes(text) as f64 <= max_bytes
}

fn ticked<'a>(items: impl IntoIterator<Item = &'a String>) -> String {
    items
        .into_iter()
        .map(|item| format!("`{item}`"))
        .collect::<Vec<_>>()
        .join(", ")
}

/// `, +N` for the items a list leaves out.
fn rest_suffix(rest: usize) -> String {
    if rest > 0 {
        format!(", +{rest}")
    } else {
        String::new()
    }
}

fn render_root(facts: &SummariesFacts, layout: SummariesLayout) -> String {
    let root = &facts.root;
    let area_items: Vec<String> = root
        .top_areas
        .iter()
        .map(|a| format!("`{}` ({}m, {}f, {}L)", a.area, a.modules, a.files, a.lines))
        .collect();
    let render = |max_areas: usize, max_tooling: usize| {
        let shown_areas = &area_items[..max_areas.min(area_items.len())];
        let rem_areas = area_items.len() - shown_areas.len();
        let shown_tooling = &root.tooling_entries[..max_tooling.min(root.tooling_entries.len())];
        let rem_tooling = root.tooling_entries.len() - shown_tooling.len();
        let pm = root.package_manager.as_deref().unwrap_or("pnpm");

        let mut lines = vec![
            format!(
                "Repo `{}`: {} production/tooling files ({}L) across {} depth-{} modules, {} cross-module edges.",
                facts.repo,
                root.prod_files_count,
                root.total_lines,
                root.module_count,
                number_to_string(facts.depth),
                root.cross_module_edge_count,
            ),
            String::new(),
        ];
        let areas = shown_areas.join(", ");
        lines.push(format!(
            "- **Top-level areas**: {}{}",
            if areas.is_empty() { "none" } else { &areas },
            rest_suffix(rem_areas),
        ));
        if !root.check_commands.is_empty() {
            lines.push(format!(
                "- **Checks** (`{pm}`): {}",
                ticked(&root.check_commands)
            ));
        }
        let tooling = ticked(shown_tooling);
        let more = if rem_tooling > 0 {
            format!(", +{rem_tooling} more")
        } else {
            String::new()
        };
        lines.push(format!(
            "- **Entry points & tooling**: {}{more}",
            if tooling.is_empty() {
                "see subfolder summaries"
            } else {
                &tooling
            },
        ));
        lines.push(format!(
            "- **Not covered**: computed or unresolved import targets, runtime-only loading, worker `postMessage`, DOM/event bindings, {} test files, {} generated / {} config files.",
            root.excluded_stats.test_files,
            root.excluded_stats.generated_files,
            root.excluded_stats.config_files,
        ));
        wrap_block(facts.sha12.as_deref(), &lines, layout)
    };

    let mut fallback = String::new();
    for (max_areas, max_tooling) in [(8, 5), (6, 4), (5, 3), (4, 2), (3, 2), (2, 1)] {
        fallback = render(max_areas, max_tooling);
        if within_budget(&fallback, facts.max_tokens, facts.max_bytes) {
            break;
        }
    }
    fallback
}

// @topic summary-tree-encoding
pub fn section_file_for(physical_dir: &str, slug: &str, layout: SummariesLayout) -> String {
    match (layout, physical_dir) {
        (SummariesLayout::Tree, ".") => TREE_SUMMARY_FILENAME.to_string(),
        (SummariesLayout::Tree, dir) => format!("{dir}/{TREE_SUMMARY_FILENAME}"),
        (SummariesLayout::Flat, ".") => "_root.md".to_string(),
        (SummariesLayout::Flat, _) => format!("{slug}.md"),
    }
}

// @topic summary-tree-encoding
pub fn encode_summaries(
    facts: &SummariesFacts,
    layout: Option<SummariesLayout>,
) -> SummariesBundle {
    let layout = layout.unwrap_or(DEFAULT_SUMMARY_LAYOUT);
    let section =
        |module: &str, physical_dir: &str, slug: &str, text: String| SummarySectionOutput {
            section: SummariesManifestSection {
                module: module.to_string(),
                physical_dir: physical_dir.to_string(),
                section_file: section_file_for(physical_dir, slug, layout),
                bytes: utf8_bytes(&text),
                approx_tokens: approx_tokens(&text),
                over_budget: !within_budget(&text, facts.max_tokens, facts.max_bytes),
            },
            text,
        };

    let mut sections = vec![section("(root)", ".", "_root", render_root(facts, layout))];
    for m in &facts.modules {
        let text = render_module(facts, m, layout);
        sections.push(section(&m.module, &m.physical_dir, &m.slug, text));
    }

    let manifest_sections: Vec<SummariesManifestSection> =
        sections.iter().map(|s| s.section.clone()).collect();

    // The first of equal extremes wins, so only a strictly better section replaces the best.
    let mut max_section = &manifest_sections[0];
    let mut min_section = &manifest_sections[0];
    for s in &manifest_sections {
        if s.approx_tokens > max_section.approx_tokens {
            max_section = s;
        }
        if s.approx_tokens < min_section.approx_tokens {
            min_section = s;
        }
    }

    let manifest_tsv = manifest_sections
        .iter()
        .map(|s| {
            format!(
                "{}\t{}\t{}\t{}",
                s.physical_dir,
                s.section_file,
                s.module,
                number_to_string(s.approx_tokens)
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";

    let tree = layout == SummariesLayout::Tree;
    let manifest = SummariesManifest {
        schema_version: facts.schema_version,
        generator_version: facts.generator_version.clone(),
        layout,
        repo: facts.repo.clone(),
        revision: facts.revision.clone(),
        sha12: facts.sha12.clone(),
        pinned: facts.pinned,
        depth: facts.depth,
        max_tokens: facts.max_tokens,
        max_bytes: facts.max_bytes,
        section_count: manifest_sections.len(),
        root_sections: 1,
        module_sections: facts.modules.len(),
        over_budget_count: manifest_sections.iter().filter(|s| s.over_budget).count(),
        max_section_tokens: max_section.approx_tokens,
        max_section_folder: max_section.physical_dir.clone(),
        min_section_tokens: min_section.approx_tokens,
        min_section_folder: min_section.physical_dir.clone(),
        suggested_root_line: tree.then(|| SUGGESTED_ROOT_CLAUDE_LINE.to_string()),
        ignore_file: tree.then(|| TREE_IGNORE_FILENAME.to_string()),
        sections: manifest_sections,
    };

    SummariesBundle {
        manifest,
        manifest_tsv,
        sections,
        ignore_file: tree.then(|| SummariesAuxiliaryFile {
            file: TREE_IGNORE_FILENAME.to_string(),
            text: format!("{TREE_IGNORE_LINE}\n"),
        }),
    }
}
