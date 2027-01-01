//! @feature review-picture-generation

mod co_change;
mod coverage;
mod link_changes;
mod quiet_changes;
mod runtime_delta;
mod runtime_routes;

views! {
    link_changes LinkChanges "link-changes",
    quiet_changes QuietChanges "quiet-changes",
    coverage Coverage "coverage",
    co_change CoChange "co-change",
    runtime_routes RuntimeRoutes "runtime-routes",
    runtime_delta RuntimeDelta "runtime-delta",
}

/// Serializable view registry metadata; a view may provide text and cards only with no picture.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewRegistryDescriptor {
    /// 1.
    pub schema_version: u32,
    pub id: ViewId,
    pub description: String,
    /// `text`.
    pub default_output: String,
    pub has_text: bool,
    pub has_cards: bool,
    pub has_picture: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_technique: Option<String>,
    pub techniques: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interactive_tab: Option<String>,
}

pub fn require_view(view_id: &str) -> Result<&'static ViewRegistryEntry, String> {
    view_entry(view_id).ok_or_else(|| {
        let ids: Vec<&str> = PICTURE_REGISTRY.iter().map(|entry| entry.id).collect();
        format!("Unknown view {view_id}; available: {}", ids.join(", "))
    })
}

// @topic png-canvas-raster
pub fn render_view_picture(
    view_id: &str,
    facts: &ViewFacts,
    technique: Option<&str>,
) -> Result<crate::draw::RenderedPicture, String> {
    let entry = require_view(view_id)?;
    let technique = technique
        .or(entry.default_technique)
        .filter(|technique| !technique.is_empty());
    let Some(technique) = technique.filter(|_| !entry.techniques.is_empty()) else {
        return Err(format!(
            "View {view_id} has no picture renderer (text and cards only)"
        ));
    };
    entry.draw(facts, technique)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_shared_technique_does_not_make_view_facts_interchangeable() {
        let facts = require_view("coverage")
            .unwrap()
            .decode_facts(&serde_json::json!({
                "view":"V2", "coverageRevisionStatus":"missing", "coverageMissing":true,
                "sortKey":"lines_desc_then_label", "recentCommitsWindow":15,
                "commitsCount":0, "folderDepth":2, "tracks":[], "notes":[], "rows":[], "files":[]
            }))
            .unwrap();
        assert_eq!(
            render_view_picture("quiet-changes", &facts, Some("board")).unwrap_err(),
            "View quiet-changes cannot draw another view's facts"
        );
        assert!(
            render_view_picture("unknown", &facts, None)
                .unwrap_err()
                .starts_with("Unknown view unknown; available: ")
        );
    }
}
