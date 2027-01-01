use indexmap::{IndexMap, IndexSet};

use archlens_core::model::ExecutionBinding;

pub(super) struct BindingState {
    records: IndexMap<String, ExecutionBinding>,
    defaults: IndexSet<String>,
}

impl BindingState {
    pub(super) fn new() -> Self {
        Self {
            records: IndexMap::new(),
            defaults: IndexSet::new(),
        }
    }

    pub(super) fn default_exists(&self, id: &str) -> bool {
        self.defaults.contains(id)
    }

    pub(super) fn add_default(&mut self, id: String) {
        self.defaults.insert(id);
    }

    pub(super) fn insert(&mut self, binding: ExecutionBinding) {
        self.records.insert(binding.id.clone(), binding);
    }

    pub(super) fn snapshot(&self) -> Vec<ExecutionBinding> {
        self.records.values().cloned().collect()
    }
}
