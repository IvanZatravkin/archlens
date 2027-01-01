#[cfg(any(feature = "summaries-facts", feature = "summaries-encode"))]
use super::outcome::{Fail, Outcome};
#[cfg(any(feature = "summaries-facts", feature = "summaries-encode"))]
use serde_json::Value;

#[cfg(feature = "summaries-facts")]
pub(super) fn summaries_facts(name: &str, a: &mut [Value]) -> Option<Outcome> {
    use super::read::{arg, field, out};
    use archlens_review::summaries::facts::*;
    let report = (name == "fromReview").then(|| super::read::owned(a, 0));
    let report = || report.expect("a function that takes a report");
    let text = |i: usize| arg::<String>(a, i);
    let run = || -> Outcome {
        match name {
            "cmpCi" => out(cmp_ci(&text(0)?, &text(1)?) as i8),
            "isExcludedSectionPath" => out(is_excluded_section_path(&text(0)?)),
            "physicalDirOf" => out(physical_dir_of(
                &text(0)?,
                &arg::<Vec<String>>(a, 1)?,
                arg::<Option<f64>>(a, 2)?
                    .unwrap_or(archlens_review::summaries::model::DEFAULT_SUMMARY_DEPTH),
            )),
            "shortPathInDir" => out(short_path_in_dir(&text(0)?, &text(1)?)),
            "extractFileRole" => out(extract_file_role(
                arg::<Option<String>>(a, 0)?.as_deref(),
                arg(a, 1)?,
            )),
            "fromAnalysis" => {
                let o = &a[2];
                out(from_analysis(
                    &arg(a, 0)?,
                    &arg(a, 1)?,
                    FromAnalysisOptions {
                        repo_name: field(o, "repoName")?,
                        config_files_count: field(o, "configFilesCount")?,
                        module_roots: field(o, "moduleRoots")?,
                        depth: field(o, "depth")?,
                        max_tokens: field(o, "maxTokens")?,
                    },
                ))
            }
            "fromReview" => {
                let o = a.get(1).unwrap_or(&Value::Null);
                out(from_review(
                    &report()?,
                    FromReviewOptions {
                        repo_name: field(o, "repoName")?,
                        depth: field(o, "depth")?,
                        max_tokens: field(o, "maxTokens")?,
                    },
                ))
            }
            "buildSummariesFacts" => out(build_summaries_facts(&arg(a, 0)?)),
            // Not a TypeScript export: the facts of a repository, to compare signatures before they are cut.
            "repository" => {
                let repo = text(0)?;
                let mut config = archlens_core::validate_config_value(&arg(a, 2)?)
                    .map(|user| archlens_types::Config::clone(&user))
                    .map_err(|e| e.to_string())?;
                if let Some(project) = arg::<Option<String>>(a, 3)? {
                    config.project = Some(project);
                }
                let path = std::path::Path::new(&repo);
                let made =
                    archlens_cli::analysis::analyze_revision(path, &text(1)?, &config, None)?;
                let configs = made
                    .files
                    .keys()
                    .filter(|path| archlens_core::util::is_config(path))
                    .count();
                let name = path.file_name().unwrap_or_default().to_string_lossy();
                out(build_summaries_facts(&from_analysis(
                    &made.analysis,
                    &made.files.into_iter().collect(),
                    FromAnalysisOptions {
                        repo_name: name.into_owned(),
                        config_files_count: Some(configs),
                        module_roots: None,
                        depth: arg(a, 4)?,
                        max_tokens: arg(a, 5)?,
                    },
                )))
            }
            _ => Err(Fail::Harness("unknown".into())),
        }
    };
    [
        "cmpCi",
        "isExcludedSectionPath",
        "physicalDirOf",
        "shortPathInDir",
        "extractFileRole",
        "fromAnalysis",
        "fromReview",
        "buildSummariesFacts",
        "repository",
    ]
    .contains(&name)
    .then(run)
}

#[cfg(feature = "summaries-encode")]
pub(super) fn summaries_encode(name: &str, a: &[Value]) -> Option<Outcome> {
    use super::read::{arg, field, out};
    use archlens_review::summaries::encode::*;
    use archlens_review::summaries::model::SummariesLayout;
    let text = |i: usize| arg::<String>(a, i);
    let layout =
        |i: usize| arg::<Option<SummariesLayout>>(a, i).map(|l| l.unwrap_or(SummariesLayout::Flat));
    let run = || -> Outcome {
        match name {
            "utf8Bytes" => out(utf8_bytes(&text(0)?)),
            "approxTokens" => out(approx_tokens(&text(0)?)),
            "wrapBlock" => out(wrap_block(
                arg::<Option<String>>(a, 0)?.as_deref(),
                &arg::<Vec<String>>(a, 1)?,
                layout(2)?,
            )),
            "truncateSig" => out(truncate_sig(&text(0)?, arg(a, 1)?)),
            "sectionFileFor" => out(section_file_for(&text(0)?, &text(1)?, layout(2)?)),
            "encodeSummaries" => {
                let layout = field(a.get(1).unwrap_or(&Value::Null), "layout")?;
                out(encode_summaries(&arg(a, 0)?, layout))
            }
            _ => Err(Fail::Harness("unknown".into())),
        }
    };
    [
        "utf8Bytes",
        "approxTokens",
        "wrapBlock",
        "truncateSig",
        "sectionFileFor",
        "encodeSummaries",
    ]
    .contains(&name)
    .then(run)
}
