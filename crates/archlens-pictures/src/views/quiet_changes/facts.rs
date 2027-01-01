mod candidates;
mod ranking;

use crate::facts::build_context;
use archlens_core::model::ReviewViewsData;
use archlens_core::workspace::folders::FolderResolver;

use super::types::QuietChangesFacts;

pub fn build_quiet_changes_facts(
    data: &ReviewViewsData,
    folders: &FolderResolver,
) -> Result<QuietChangesFacts, String> {
    let Some(decisions) = &data.decisions else {
        return Err("The report has no decisions.base/decisions.head section; rerun archlens-review on a capture with decision extraction.".to_string());
    };
    let context = build_context(data, folders);
    let units = candidates::collect_candidates(data, &context, folders, decisions);
    Ok(ranking::rank(context, units))
}
