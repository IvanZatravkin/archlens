use archlens_core::runtime::model::{RuntimeDeltaFolderFact, RuntimeDeltaRouteFact};

pub use archlens_core::runtime::model::RuntimeDeltaFacts;

// @topic source-map-runtime
pub struct SelectedDeltaRows<'a> {
    pub routes: Vec<&'a RuntimeDeltaRouteFact>,
    pub folders: Vec<&'a RuntimeDeltaFolderFact>,
}
