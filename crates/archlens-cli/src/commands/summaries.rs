//! Mirrors `src/cli/summaries.ts`: per-folder orientation sections from a repository or a saved
//! review.

use super::StackPolicy;

use std::fs;
use std::io::{ErrorKind, Write};
use std::path::Path;

use archlens_core::js::{
    json_parse, json_stringify, json_stringify_pretty, number_to_string, path_basename,
    path_dirname, path_resolve, to_number,
};
use archlens_core::util::is_config;
use archlens_core::validate_config_value;
use archlens_review::summaries::encode::encode_summaries;
use archlens_review::summaries::facts::{
    FromAnalysisOptions, FromReviewOptions, build_summaries_facts, from_analysis, from_review,
};
use archlens_review::summaries::model::{
    DEFAULT_SUMMARY_DEPTH, DEFAULT_SUMMARY_LAYOUT, DEFAULT_SUMMARY_MAX_TOKENS,
    SUGGESTED_ROOT_CLAUDE_LINE, SummariesInput, SummariesLayout,
};
use archlens_review::summaries::uncovered::uncovered_lines;
use archlens_store::review_store::read_review_report;
use archlens_types::Config;
use serde_json::Value;

use crate::analysis::{RevisionAnalysis, analyze_revision};
use crate::args::{OptionKind, ParsedArgs, parse_args};
use crate::{check_out_file, current_dir, fs_message, print_line};

pub(super) const STACK_POLICY: StackPolicy = StackPolicy::Large;

pub(super) fn help() -> String {
    format!(
        "ArchLens summaries — emit compact per-folder orientation sections for implementers (never reviewers)

  node dist/cli/summaries.js --repo /path/to/repo [--rev HEAD] --out /path/to/out
  node dist/cli/summaries.js --repo /path/to/repo [--rev HEAD] --layout tree --out /path/to/out
  node dist/cli/summaries.js --report reviews/pr --out /path/to/out

With --layout flat (default), writes one <slug>.md per depth-N production folder plus _root.md, manifest.tsv, and manifest.json.
With --layout tree, writes <out>/ARCHLENS.md and <out>/<rel-dir>/ARCHLENS.md (mirroring folders), <out>/.ignore (!ARCHLENS.md for rg), manifest.tsv, and manifest.json, and prints one suggested root CLAUDE.md line.
Never modifies CLAUDE.md or AGENTS.md, and never writes into the analysed repository unless --out points there explicitly.

--repo path         Git repository path (mutually exclusive with --report)
--rev ref           Git revision to analyze (default HEAD; requires --repo)
--report dir        Report directory written by archlens-review (head side; mutually exclusive with --repo)
--out dir           Output directory (required; refuses non-empty directory unless --force)
--layout mode       Output layout: flat (default) or tree (ARCHLENS.md per folder)
--force             Allow writing into a non-empty --out directory
--cache dir         Optional analysis cache directory (only with --repo)
--config file.json  Trusted data-only analysis configuration (only with --repo)
--project tsconfig  Repository-relative compiler configuration (only with --repo)
--depth N           Max folder depth within package/src roots (default {depth})
--max-tokens N      Target token cap per section (default {max_tokens}; maxBytes = floor(N * 3.5))
--json              Print manifest.json to stdout
--help              Print this help
",
        depth = number_to_string(DEFAULT_SUMMARY_DEPTH),
        max_tokens = number_to_string(DEFAULT_SUMMARY_MAX_TOKENS),
    )
}

fn parse_positive_int(raw: Option<&str>, fallback: f64, flag: &str) -> Result<f64, String> {
    let Some(raw) = raw else {
        return Ok(fallback);
    };
    let n = to_number(raw);
    // `Number.isSafeInteger`; NaN and the infinities fail the first comparison or the bound.
    if n.fract() == 0.0 && (1.0..=9_007_199_254_740_991.0).contains(&n) {
        return Ok(n);
    }
    Err(format!(
        "{flag} must be a positive integer (got {}).",
        json_stringify(&Value::from(raw))
    ))
}

fn parse_layout(raw: Option<&str>) -> Result<SummariesLayout, String> {
    match raw {
        None => Ok(DEFAULT_SUMMARY_LAYOUT),
        Some("flat") => Ok(SummariesLayout::Flat),
        Some("tree") => Ok(SummariesLayout::Tree),
        Some(other) => Err(format!(
            "--layout must be \"flat\" or \"tree\" (got {}).",
            json_stringify(&Value::from(other))
        )),
    }
}

fn make_dirs(path: &str) -> Result<(), String> {
    fs::create_dir_all(path).map_err(|e| fs_message(&e, "mkdir", path))
}

fn write_file(path: &str, text: &str) -> Result<(), String> {
    fs::write(path, text).map_err(|e| fs_message(&e, "open", path))
}

/// Validates every target before creating folders or writing the first file.
fn write_out_files(out_dir: &str, files: &[(&str, &str)]) -> Result<(), String> {
    let mut dests = Vec::with_capacity(files.len());
    for &(rel_file, _) in files {
        let dest = path_resolve(out_dir, &[rel_file]);
        check_out_file(out_dir, &dest, rel_file)?;
        dests.push(dest);
    }
    make_dirs(out_dir)?;
    for ((_, text), dest) in files.iter().zip(dests) {
        make_dirs(&path_dirname(&dest))?;
        write_file(&dest, text)?;
    }
    Ok(())
}

#[cfg(test)]
fn write_out_file(out_dir: &str, rel_file: &str, text: &str) -> Result<(), String> {
    write_out_files(out_dir, &[(rel_file, text)])
}

/// `--out` may be missing or an empty directory; `--force` also takes a filled one.
fn check_out_dir(out_dir: &str, given: &str, force: bool) -> Result<(), String> {
    if !Path::new(out_dir).exists() {
        return Ok(());
    }
    if !Path::new(out_dir).is_dir() {
        return Err(format!("--out exists and is not a directory: {given}"));
    }
    let mut entries = fs::read_dir(out_dir).map_err(|e| fs_message(&e, "scandir", out_dir))?;
    if entries.next().is_some() && !force {
        return Err(format!(
            "Output directory already exists and is not empty: {given}"
        ));
    }
    Ok(())
}

fn read_config(file: Option<&str>) -> Result<Config, String> {
    let value = match file {
        Some(file) => {
            let bytes = fs::read(file).map_err(|e| {
                // Node opens a directory and fails only when reading it.
                let syscall = if e.kind() == ErrorKind::IsADirectory {
                    "read"
                } else {
                    "open"
                };
                fs_message(&e, syscall, file)
            })?;
            json_parse(&String::from_utf8_lossy(&bytes))?
        }
        None => Value::Object(serde_json::Map::new()),
    };
    validate_config_value(&value)
        .map(|user| Config::clone(&user))
        .map_err(|e| e.to_string())
}

fn repository_input(
    v: &ParsedArgs,
    repo: &str,
    cwd: &str,
    depth: f64,
    max_tokens: f64,
) -> Result<(SummariesInput, Vec<String>, Vec<String>), String> {
    let repo_path = path_resolve(cwd, &[repo]);
    let mut config = read_config(v.non_empty("config"))?;
    if let Some(project) = v.non_empty("project") {
        config.project = Some(project.to_string());
    }
    let cache_dir = v.non_empty("cache").map(|dir| path_resolve(cwd, &[dir]));
    let RevisionAnalysis { analysis, files } = analyze_revision(
        Path::new(&repo_path),
        v.value("rev").unwrap_or("HEAD"),
        &config,
        cache_dir.as_deref().map(Path::new),
    )?;
    let config_files_count = files.keys().filter(|path| is_config(path)).count();
    let input = from_analysis(
        &analysis,
        &files.into_iter().collect(),
        FromAnalysisOptions {
            repo_name: path_basename(&repo_path),
            config_files_count: Some(config_files_count),
            module_roots: None,
            depth: Some(depth),
            max_tokens: Some(max_tokens),
        },
    );
    Ok((input, analysis.inventory, analysis.diagnostics))
}

// @topic summary-tree-encoding
pub fn run(args: &[String]) -> Result<(), String> {
    use OptionKind::{Boolean, String as Text};
    let v = parse_args(
        args,
        &[
            ("repo", Text),
            ("rev", Text),
            ("report", Text),
            ("out", Text),
            ("layout", Text),
            ("force", Boolean),
            ("cache", Text),
            ("config", Text),
            ("project", Text),
            ("depth", Text),
            ("max-tokens", Text),
            ("json", Boolean),
            ("help", Boolean),
        ],
    )?;
    if v.flag("help") {
        print_line(&help());
        return Ok(());
    }
    let cwd = current_dir()?;
    let (repo, report) = (v.non_empty("repo"), v.non_empty("report"));
    if repo.is_some() == report.is_some() {
        return Err("Specify exactly one of --repo or --report.".to_string());
    }
    let out = v.non_empty("out").ok_or("--out is required.")?;
    let repo_only = ["rev", "cache", "config", "project"];
    if repo.is_none() && repo_only.iter().any(|name| v.non_empty(name).is_some()) {
        return Err("--rev, --cache, --config, and --project require --repo.".to_string());
    }

    let layout = parse_layout(v.value("layout"))?;
    let depth = parse_positive_int(v.value("depth"), DEFAULT_SUMMARY_DEPTH, "--depth")?;
    let max_tokens = parse_positive_int(
        v.value("max-tokens"),
        DEFAULT_SUMMARY_MAX_TOKENS,
        "--max-tokens",
    )?;

    let out_dir = path_resolve(&cwd, &[out]);
    check_out_dir(&out_dir, out, v.flag("force"))?;

    let (input, inventory, diagnostics) = match repo {
        Some(repo) => repository_input(&v, repo, &cwd, depth, max_tokens)?,
        None => {
            let data = read_review_report(Path::new(report.unwrap_or_default()))
                .map_err(|e| e.to_string())?
                .data;
            let input = from_review(
                &data,
                FromReviewOptions {
                    repo_name: None,
                    depth: Some(depth),
                    max_tokens: Some(max_tokens),
                },
            );
            (
                input,
                data.review.head.inventory,
                data.review.head.diagnostics,
            )
        }
    };

    let facts = build_summaries_facts(&input);
    let bundle = encode_summaries(&facts, Some(layout));
    let summarised = facts
        .modules
        .iter()
        .map(|module| module.physical_dir.as_str())
        .collect();
    let uncovered = uncovered_lines(&input, &summarised, &inventory, &diagnostics);
    let m = &bundle.manifest;
    let manifest = serde_json::to_value(m).map_err(|e| e.to_string())?;
    let manifest_json = json_stringify_pretty(&manifest, 2) + "\n";

    let mut targets: Vec<(&str, &str)> = bundle
        .sections
        .iter()
        .map(|s| (s.section.section_file.as_str(), s.text.as_str()))
        .collect();
    if let Some(ignore) = &bundle.ignore_file {
        targets.push((ignore.file.as_str(), ignore.text.as_str()));
    }
    targets.push(("manifest.tsv", bundle.manifest_tsv.as_str()));
    targets.push(("manifest.json", manifest_json.as_str()));
    write_out_files(&out_dir, &targets)?;

    if v.flag("json") {
        // As with `print_line`, a reader that closed the pipe early is not an error.
        let _ = std::io::stdout().write_all(manifest_json.as_bytes());
        for line in &uncovered {
            eprintln!("{line}");
        }
    } else {
        print_line(&format!(
            "{}@{}: sections={} (modules={}), max={}t ({}), min={}t ({}) -> {out_dir}",
            m.repo,
            m.sha12.as_deref().unwrap_or("unpinned"),
            m.section_count,
            m.module_sections,
            number_to_string(m.max_section_tokens),
            m.max_section_folder,
            number_to_string(m.min_section_tokens),
            m.min_section_folder,
        ));
        if layout == SummariesLayout::Tree {
            print_line(&format!(
                "Suggested root CLAUDE.md line:\n{SUGGESTED_ROOT_CLAUDE_LINE}"
            ));
        }
        for line in &uncovered {
            print_line(line);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_are_read_as_number_reads_them() {
        for (raw, expected) in [("1e2", 100.0), (" 5 ", 5.0), ("0x10", 16.0)] {
            assert_eq!(parse_positive_int(Some(raw), 3.0, "--depth"), Ok(expected));
        }
        for raw in ["", "0", "1.5", "Infinity", "9007199254740992"] {
            assert_eq!(
                parse_positive_int(Some(raw), 3.0, "--depth").unwrap_err(),
                format!("--depth must be a positive integer (got \"{raw}\").")
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn write_out_file_refuses_symlinks_escaping_out() {
        let tmp = tempfile::tempdir().unwrap();
        let out = tmp.path().join("out");
        let outside = tmp.path().join("outside");
        fs::create_dir_all(&out).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let victim = outside.join("victim.md");
        fs::write(&victim, "KEEP").unwrap();
        std::os::unix::fs::symlink(&victim, out.join("ARCHLENS.md")).unwrap();
        std::os::unix::fs::symlink(&outside, out.join("sub")).unwrap();
        std::os::unix::fs::symlink(out.join("missing/target.md"), out.join("dangling.md")).unwrap();
        let out_str = out.to_str().unwrap();

        assert!(write_out_file(out_str, "ARCHLENS.md", "NEW").is_err());
        assert!(write_out_file(out_str, "sub/ARCHLENS.md", "NEW").is_err());
        assert!(write_out_file(out_str, "dangling.md", "NEW").is_err());
        assert_eq!(fs::read_to_string(&victim).unwrap(), "KEEP");
        assert!(!outside.join("ARCHLENS.md").exists());
    }

    #[cfg(unix)]
    #[test]
    fn write_out_files_checks_all_targets_and_refuses_hard_links() {
        let tmp = tempfile::tempdir().unwrap();
        let out = tmp.path().join("out");
        let outside = tmp.path().join("outside");
        fs::create_dir_all(&out).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let victim = outside.join("victim.md");
        fs::write(&victim, "KEEP").unwrap();
        let hard = out.join("hard.md");
        fs::hard_link(&victim, &hard).unwrap();
        let out_str = out.to_str().unwrap();

        let err = write_out_files(out_str, &[("safe.md", "SAFE"), ("hard.md", "OVERWRITE")])
            .expect_err("hard link inside --out must be refused");
        assert!(err.contains("hard link"), "{err}");
        assert_eq!(fs::read_to_string(&victim).unwrap(), "KEEP");
        assert!(
            !out.join("safe.md").exists(),
            "first file must not be written when a later target fails validation"
        );
    }

    #[test]
    fn write_out_files_refuses_directory_destination_and_keeps_existing_marker() {
        let tmp = tempfile::tempdir().unwrap();
        let out = tmp.path().join("out");
        fs::create_dir_all(out.join("manifest.json")).unwrap();
        let tsv = out.join("manifest.tsv");
        fs::write(&tsv, "KEEP").unwrap();
        let out_str = out.to_str().unwrap();

        assert!(
            write_out_files(out_str, &[("manifest.tsv", "NEW"), ("manifest.json", "{}")],).is_err(),
            "directory at manifest.json must be refused before writing manifest.tsv"
        );
        assert_eq!(fs::read_to_string(&tsv).unwrap(), "KEEP");

        // Regular file in place of a parent directory is also refused.
        let file_parent = out.join("sub");
        fs::write(&file_parent, "FILE").unwrap();
        assert!(
            write_out_files(
                out_str,
                &[("manifest.tsv", "NEW"), ("sub/ARCHLENS.md", "X")],
            )
            .is_err(),
            "non-directory parent must be refused before writing manifest.tsv"
        );
        assert_eq!(fs::read_to_string(&tsv).unwrap(), "KEEP");

        // Removing the conflicting directory lets a repeated forced write succeed.
        fs::remove_dir(out.join("manifest.json")).unwrap();
        write_out_files(out_str, &[("manifest.tsv", "NEW"), ("manifest.json", "{}")]).unwrap();
        assert_eq!(fs::read_to_string(&tsv).unwrap(), "NEW");
        assert_eq!(fs::read_to_string(out.join("manifest.json")).unwrap(), "{}");

        // Symlinked in-root directory as a parent works; symlinked directory as final dest fails.
        #[cfg(unix)]
        {
            fs::create_dir_all(out.join("real-dir")).unwrap();
            std::os::unix::fs::symlink(out.join("real-dir"), out.join("dir-link")).unwrap();
            write_out_files(out_str, &[("dir-link/ok.md", "OK")]).unwrap();
            assert_eq!(
                fs::read_to_string(out.join("real-dir/ok.md")).unwrap(),
                "OK"
            );
            assert!(write_out_files(out_str, &[("dir-link", "BAD")]).is_err());
        }
    }
}
