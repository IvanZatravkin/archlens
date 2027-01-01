use archlens_evidence::Demand;
use archlens_query::BatchCollection;
use archlens_types::graph::ValueRequest;
use archlens_types::graph::attach::{Family, JoinKey};
use serde_json::Value;

use super::ViewGroup;

// Families whose demand requires no source code can skip compilation even when
// their join key is EntityId (for example, commit-keyed rows and tables).
pub(super) fn files_only(
    families: &[Family],
    demand: &Demand,
    query: &Value,
) -> Result<bool, archlens_query::QueryError> {
    if archlens_query::files_only(families, query)? {
        return Ok(true);
    }
    if demand.code() {
        return Ok(false);
    }
    let no_code: Vec<Family> = families
        .iter()
        .map(|&family| Family {
            key: JoinKey::File,
            ..family
        })
        .collect();
    archlens_query::files_only(&no_code, query)
}

#[derive(Default)]
pub(super) struct GroupPlan {
    full_questions: Vec<String>,
    inputs_forced_full: bool,
    pub(super) values: Vec<ValueRequest>,
    pub(super) external_jsx: bool,
    rust_paths: Vec<String>,
    unsupported_batch_questions: Vec<String>,
}

impl GroupPlan {
    pub(super) fn record(
        &mut self,
        id: &str,
        code: bool,
        inputs_forced: bool,
        collection: BatchCollection,
    ) {
        if let Some(path) = collection.rust_file {
            self.rust_paths.push(path);
        } else if code && !collection.narrow_graph {
            if inputs_forced {
                self.inputs_forced_full = true;
            } else {
                self.full_questions.push(id.to_owned());
            }
        } else if !collection.repository_files {
            self.unsupported_batch_questions.push(id.to_owned());
        }
        self.values.extend(collection.values);
        self.external_jsx |= collection.external_jsx;
    }
}

pub(super) struct PlanDecision {
    pub(super) plan: &'static str,
    pub(super) reason: Option<String>,
    pub(super) rust_paths: Vec<String>,
}

pub(super) fn choose_plan(groups: &[ViewGroup], capture_inputs: bool) -> PlanDecision {
    let code_groups: Vec<&ViewGroup> = groups.iter().filter(|g| g.code).collect();
    if code_groups.is_empty() {
        return PlanDecision {
            plan: "inventory",
            reason: None,
            rust_paths: Vec::new(),
        };
    }
    let full_ids: Vec<&str> = code_groups
        .iter()
        .flat_map(|g| g.plan.full_questions.iter().map(String::as_str))
        .collect();
    if !full_ids.is_empty() {
        let reason = if let [only] = full_ids.as_slice() {
            format!("Question '{only}' requires full analysis")
        } else {
            let quoted: Vec<_> = full_ids.iter().map(|id| format!("'{id}'")).collect();
            format!("Questions {} require full analysis", preview(&quoted))
        };
        return PlanDecision {
            plan: "full",
            reason: Some(reason),
            rust_paths: Vec::new(),
        };
    }
    if capture_inputs
        && code_groups
            .iter()
            .any(|g| g.plan.inputs_forced_full || !g.plan.rust_paths.is_empty())
    {
        return PlanDecision {
            plan: "full",
            reason: Some("Capture inputs require full analysis".to_string()),
            rust_paths: Vec::new(),
        };
    }

    let rust_paths: Vec<String> = groups
        .iter()
        .flat_map(|group| group.plan.rust_paths.iter().cloned())
        .collect();
    if !rust_paths.is_empty() {
        let unsupported: Vec<&str> = groups
            .iter()
            .flat_map(|group| {
                group
                    .plan
                    .unsupported_batch_questions
                    .iter()
                    .map(String::as_str)
            })
            .collect();
        if !unsupported.is_empty() {
            let reason = if let [only] = unsupported.as_slice() {
                format!("Question '{only}' requires full analysis with Rust values")
            } else {
                let quoted: Vec<_> = unsupported.iter().map(|id| format!("'{id}'")).collect();
                format!(
                    "Questions {} require full analysis with Rust values",
                    preview(&quoted)
                )
            };
            return PlanDecision {
                plan: "full",
                reason: Some(reason),
                rust_paths: Vec::new(),
            };
        }
        return PlanDecision {
            plan: "values",
            reason: None,
            rust_paths,
        };
    }

    let plan = if code_groups.iter().any(|g| !g.plan.values.is_empty()) {
        "values"
    } else {
        "imports"
    };
    PlanDecision {
        plan,
        reason: None,
        rust_paths: Vec::new(),
    }
}

fn preview(items: &[String]) -> String {
    let head = items.iter().take(3).cloned().collect::<Vec<_>>().join(", ");
    if items.len() > 3 {
        format!("{head} and {} more", items.len() - 3)
    } else {
        head
    }
}
