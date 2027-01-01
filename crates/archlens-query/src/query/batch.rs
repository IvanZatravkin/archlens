use std::borrow::Cow;

use archlens_engine::graph::Engine;
use serde_json::Value;

use super::schema::QueryError;
use super::{QueryResult, evaluate, recipe, store::Store};

// @topic query-engine-evaluation
/// Reusable query indexes for evaluating several recipes against one captured engine.
pub struct BatchStore<'a> {
    store: Store<'a>,
}

impl<'a> BatchStore<'a> {
    pub fn new(engine: &'a Engine) -> Self {
        Self {
            store: Store::new(engine),
        }
    }

    /// Evaluate one query with fresh diagnostics and return surviving counts after each step.
    pub fn run(&self, query: &Value) -> Result<(QueryResult, Vec<usize>), QueryError> {
        let steps = recipe::parse_query(self.store.engine().families(), query)?;
        let evaluation = evaluate::evaluate(&self.store, &steps)?;
        let counts = evaluation.counts();
        let result = QueryResult {
            items: evaluation.items.into_iter().map(Cow::into_owned).collect(),
            limits: evaluation.limits,
            unmeasured: evaluation.unmeasured,
        };
        Ok((result, counts))
    }
}

pub use super::recipe::imports_only;

#[cfg(test)]
mod tests {
    use archlens_engine::graph::Engine;
    use archlens_types::graph::SnapshotFacts;
    use serde_json::json;

    use crate::attach::TEST_FAMILIES;

    use super::{BatchStore, imports_only};

    #[test]
    fn import_classifier_requires_checked_script_paths_and_import_steps() {
        assert!(
            imports_only(
                &TEST_FAMILIES,
                &json!([["files", "src/**/*.ts"], ["imports"]])
            )
            .unwrap()
        );
        for recipe in [
            json!([["files"], ["imports"]]),
            json!([["files", ""], ["imports"]]),
            json!([["files", "src/*.md"], ["imports"]]),
            json!([["files", {"glob":"src/*.ts", "crate":"core"}], ["imports"]]),
            json!([["repositoryFiles"], ["imports"]]),
            json!([
                ["files", "src/*.ts"],
                ["imports"],
                ["provider", "typescript"]
            ]),
        ] {
            assert!(!imports_only(&TEST_FAMILIES, &recipe).unwrap(), "{recipe}");
        }
    }

    #[test]
    fn batch_runs_reuse_indexes_but_reset_diagnostics_and_count_zeros() {
        let engine = Engine::new(Vec::new(), SnapshotFacts::default()).with_families(TEST_FAMILIES);
        let store = BatchStore::new(&engine);
        let query = json!([["repositoryFiles"], ["limit", 0]]);
        let first = store.run(&query).unwrap();
        assert!(!first.0.limits.is_empty());
        let fresh = store.run(&json!([["files", "**/*.ts"]])).unwrap();
        assert!(
            fresh
                .0
                .limits
                .iter()
                .all(|gap| gap.provider != "repository")
        );
        let second = store.run(&query).unwrap();
        assert_eq!(first.1, [0, 0]);
        assert_eq!(
            serde_json::to_value(first.0).unwrap(),
            serde_json::to_value(second.0).unwrap()
        );
        assert_eq!(first.1, second.1);
    }
}
