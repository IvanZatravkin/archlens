#[cfg(feature = "workspace-folders")]
use super::outcome::Fail;
#[cfg(any(feature = "workspace-folders", feature = "workspace-history"))]
use super::outcome::Outcome;
#[cfg(any(feature = "workspace-folders", feature = "workspace-history"))]
use serde_json::Value;

/// A resolver for one report that has been asked what TypeScript's had been asked.
#[cfg(feature = "workspace-folders")]
pub(super) fn warmed(
    data: &archlens_core::ReviewViewsData,
    warm: &[(String, Option<u32>)],
) -> archlens_core::workspace::folders::FolderResolver {
    use archlens_core::workspace::folders::{DEFAULT_FOLDER_DEPTH, FolderResolver};
    let resolver = FolderResolver::new(data);
    for (file, depth) in warm {
        resolver.folder_of(file, depth.unwrap_or(DEFAULT_FOLDER_DEPTH));
    }
    resolver
}
/// What the folder functions read of a report, each part optional as in TypeScript's `Partial<ReviewViewsData>`.
#[cfg(feature = "workspace-folders")]
#[derive(Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct PartialReport {
    module_roots: Vec<String>,
    review: PartialReview,
    artifacts: Vec<archlens_core::model::Artifact>,
    history: Option<archlens_core::workspace::model::HistoryData>,
}

#[cfg(feature = "workspace-folders")]
#[derive(Default, serde::Deserialize)]
#[serde(default)]
struct PartialReview {
    files: Vec<archlens_core::model::FileDelta>,
}

#[cfg(feature = "workspace-folders")]
impl<'a> From<&'a PartialReport> for archlens_core::workspace::folders::FolderInput<'a> {
    fn from(report: &'a PartialReport) -> Self {
        Self {
            module_roots: &report.module_roots,
            files: &report.review.files,
            artifacts: &report.artifacts,
            history: report.history.as_ref(),
        }
    }
}

#[cfg(feature = "workspace-folders")]
pub(super) fn workspace_folders(name: &str, a: &mut [Value]) -> Option<Outcome> {
    use archlens_core::workspace::folders::*;
    let run = || -> Outcome {
        match name {
            "folderOf" => {
                let data: PartialReport = super::read::owned(a, 0)?;
                let resolver = FolderResolver::new(&data);
                let calls: Vec<(String, Option<u32>)> = super::read::arg(a, 1)?;
                let labels: Vec<String> = calls
                    .iter()
                    .map(|(file, depth)| {
                        resolver.folder_of(file, depth.unwrap_or(DEFAULT_FOLDER_DEPTH))
                    })
                    .collect();
                super::read::out(labels)
            }
            "orderedChainedHistory" => super::read::out(ordered_chained_history(
                &super::read::owned::<PartialReport>(a, 0)?,
            )),
            _ => Err(Fail::Harness("unknown".into())),
        }
    };
    ["folderOf", "orderedChainedHistory"]
        .contains(&name)
        .then(run)
}

#[cfg(feature = "workspace-history")]
pub(super) fn workspace_history(name: &str, a: &[Value]) -> Option<Outcome> {
    use archlens_core::workspace::history::chain_renames;
    (name == "chainRenames").then(|| super::read::out(chain_renames(&super::read::arg(a, 0)?)))
}
