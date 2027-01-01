//! Host-side batch input validation and loaders for activity, tables, and coverage.

mod git;

use std::path::Path;

use archlens_core::connectors::checks::DEFAULT_MAX_INPUT_BYTES;
use archlens_evidence::{
    ActivityCommit, CoverageInput, DataTable, Demand, ExtraInputs, HistoryMode,
    RESERVED_TAG_DIMENSIONS, TableKey, TableRow, is_valid_tag_dimension,
};
use archlens_store::read_file_capped;
use serde::Deserialize;
use serde_json::{Map, Value};

pub(super) const DEFAULT_MAX_COMMIT_FILES: usize = 50;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum HistoryModeArg {
    Landings,
    Direct,
}

impl From<HistoryModeArg> for HistoryMode {
    fn from(mode: HistoryModeArg) -> Self {
        match mode {
            HistoryModeArg::Landings => Self::Landings,
            HistoryModeArg::Direct => Self::Direct,
        }
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum TableKeyArg {
    File,
    Symbol,
    Commit,
}

impl From<TableKeyArg> for TableKey {
    fn from(key: TableKeyArg) -> Self {
        match key {
            TableKeyArg::File => Self::File,
            TableKeyArg::Symbol => Self::Symbol,
            TableKeyArg::Commit => Self::Commit,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct TableRowArg {
    pub(super) key: String,
    pub(super) values: Map<String, Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct DataTableArg {
    pub(super) name: String,
    pub(super) key: TableKeyArg,
    pub(super) revision: String,
    pub(super) date: String,
    pub(super) origin: String,
    pub(super) rows: Vec<TableRowArg>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CoverageArg {
    pub(super) path: String,
    pub(super) root: String,
    pub(super) revision: String,
}

/// Owned host data backing borrowed `ExtraInputs` for one batch run.
pub(super) struct PreparedExtra {
    activity: Option<Vec<ActivityCommit>>,
    max_commit_files: usize,
    tables: Option<Vec<DataTable>>,
    llvm_cov: Option<CoverageInput>,
    jest: Option<CoverageInput>,
    tag_dimensions: Option<Vec<String>>,
}

impl PreparedExtra {
    pub(super) fn as_extra(&self) -> Option<ExtraInputs<'_>> {
        if self.activity.is_none()
            && self.tables.is_none()
            && self.llvm_cov.is_none()
            && self.jest.is_none()
            && self.tag_dimensions.is_none()
            && self.max_commit_files == DEFAULT_MAX_COMMIT_FILES
        {
            return None;
        }
        Some(ExtraInputs {
            activity: self.activity.as_deref(),
            max_commit_files: self.max_commit_files,
            tables: self.tables.as_deref(),
            llvm_cov: self.llvm_cov.as_ref(),
            jest: self.jest.as_ref(),
            tag_dimensions: self.tag_dimensions.as_deref(),
        })
    }
}

pub(super) fn needs_activity(demand: &Demand) -> bool {
    demand.requests_kind("git-file-activity")
        || demand.requests_kind("git-commit")
        || demand.requests_kind("git-file-pair")
        || demand.requests_kind("table-by-commit")
}

pub(super) fn needs_llvm_cov(demand: &Demand) -> bool {
    demand.requests_kind("llvm-by-function")
}

pub(super) fn needs_jest(demand: &Demand) -> bool {
    demand.requests_kind("jest-by-function")
}

pub(super) fn validate_capture(capture: &super::Capture) -> Result<(), String> {
    if capture.max_commit_files == Some(0) {
        return Err("maxCommitFiles must be a positive integer.".into());
    }
    if let Some(dims) = capture.tag_dimensions.as_deref() {
        for dim in dims {
            if RESERVED_TAG_DIMENSIONS.contains(&dim.as_str()) {
                return Err(format!(
                    "Reserved tagDimensions entry {dim:?}; summary attribute names cannot be overridden."
                ));
            }
            if !is_valid_tag_dimension(dim) {
                return Err(format!(
                    "Invalid tagDimensions entry {dim:?}; expected ^[a-z][a-z0-9-]*$."
                ));
            }
        }
    }
    if let Some(tables) = capture.tables.as_deref() {
        for table in tables {
            if [&table.name, &table.revision, &table.date, &table.origin]
                .into_iter()
                .any(|s| s.trim().is_empty())
            {
                return Err("Table metadata fields must be nonblank.".into());
            }
            for row in &table.rows {
                if row.values.values().any(|v| v.is_object() || v.is_array()) {
                    return Err("Table row values must be JSON scalars.".into());
                }
            }
        }
    }
    for coverage in [capture.llvm_cov.as_ref(), capture.jest.as_ref()]
        .into_iter()
        .flatten()
    {
        if [&coverage.path, &coverage.root, &coverage.revision]
            .into_iter()
            .any(|s| s.trim().is_empty())
        {
            return Err("Coverage input fields must be nonblank.".into());
        }
    }
    Ok(())
}

fn coverage_error(arg: &CoverageArg, detail: String) -> CoverageInput {
    CoverageInput {
        path: arg.path.clone(),
        root: arg.root.clone(),
        revision: arg.revision.clone(),
        json: None,
        error: Some(detail),
    }
}

fn load_coverage_input(arg: &CoverageArg) -> CoverageInput {
    let meta = match std::fs::symlink_metadata(&arg.path) {
        Ok(meta) => meta,
        Err(error) => {
            return coverage_error(
                arg,
                format!("Cannot read coverage file {}: {error}", arg.path),
            );
        }
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return coverage_error(
            arg,
            format!("Coverage file {} is not a regular file.", arg.path),
        );
    }
    let read = match read_file_capped(&arg.path, DEFAULT_MAX_INPUT_BYTES, None) {
        Ok(read) => read,
        Err(failure) => return coverage_error(arg, failure.detail),
    };
    match serde_json::from_slice::<Value>(&read.buffer) {
        Ok(json) => CoverageInput {
            path: arg.path.clone(),
            root: arg.root.clone(),
            revision: arg.revision.clone(),
            json: Some(json),
            error: None,
        },
        Err(error) => coverage_error(
            arg,
            format!("Invalid JSON in coverage file {}: {error}", arg.path),
        ),
    }
}

fn convert_tables(tables: &[DataTableArg]) -> Vec<DataTable> {
    tables
        .iter()
        .map(|table| DataTable {
            name: table.name.clone(),
            key: table.key.into(),
            revision: table.revision.clone(),
            date: table.date.clone(),
            origin: table.origin.clone(),
            rows: table
                .rows
                .iter()
                .map(|row| TableRow {
                    key: row.key.clone(),
                    values: row.values.clone(),
                })
                .collect(),
        })
        .collect()
}

pub(super) fn prepare_extra(
    repo: &Path,
    capture: &super::Capture,
    head_revision: Option<&str>,
    groups: &[super::ViewGroup],
) -> Result<PreparedExtra, String> {
    let want_activity = groups.iter().any(|group| needs_activity(&group.demand));
    let want_llvm = groups.iter().any(|group| needs_llvm_cov(&group.demand));
    let want_jest = groups.iter().any(|group| needs_jest(&group.demand));
    let mode = capture
        .history_mode
        .map_or_else(HistoryMode::default, Into::into);
    let activity = match (want_activity, capture.base.as_deref(), head_revision) {
        (true, Some(base), Some(head)) => Some(git::collect_activity(
            repo,
            base,
            head,
            capture.history_limit.unwrap_or(200),
            mode,
        )?),
        _ => None,
    };
    Ok(PreparedExtra {
        activity,
        max_commit_files: capture.max_commit_files.unwrap_or(DEFAULT_MAX_COMMIT_FILES),
        tables: capture.tables.as_deref().map(convert_tables),
        llvm_cov: want_llvm
            .then_some(capture.llvm_cov.as_ref())
            .flatten()
            .map(load_coverage_input),
        jest: want_jest
            .then_some(capture.jest.as_ref())
            .flatten()
            .map(load_coverage_input),
        tag_dimensions: capture
            .tag_dimensions
            .as_ref()
            .filter(|dims| !dims.is_empty())
            .cloned(),
    })
}
