//! Pure ArchLens core projections, cycles, folder-tree storage, visual tokens,
//! connectors, runtime records, workspace, diagrams, and review data.
//! Zero filesystem I/O, zero subprocesses, zero `tsrs_*` dependencies.

pub mod config;
pub mod connectors;
pub mod cycles;
pub mod diagram;
pub mod execution_config;
mod format_list;
pub mod glob_set;
pub mod js;
pub mod js_regex;
pub mod model;
pub mod projection;
pub mod review_bundle;
mod review_data;
pub mod runtime;
pub mod tree;
pub mod util;
pub mod validate;
pub mod visual_tokens;
pub mod workspace;
pub mod yaml;

pub use config::{ConfigError, UserConfig, parse_data_only_config, validate_config_value};
pub use cycles::cycles;
pub use model::*;
pub use projection::{
    build_analysis, id_of, project_declarations, project_modules, project_relations,
    signature_unavailable_unknowns,
};
pub use tree::{
    REVIEW_TREE_FORMAT, ReviewComposer, StoredRecord, TreeError, TypedComposer, folder_of,
};
pub use visual_tokens::{
    DARK, DASH_AUTHORED, DASH_INFERRED, LIGHT, Palette, css_variable_name, token_css,
};
