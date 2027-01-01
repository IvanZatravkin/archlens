use serde_json::Value;

pub(crate) struct CaptureContextProjection<'a> {
    pub(crate) head_revision: Option<&'a Value>,
    pub(crate) revision_side: Option<&'a Value>,
    pub(crate) captured_files: Option<&'a Value>,
    pub(crate) captured_hashes: Option<&'a Value>,
    pub(crate) captured_line_counts: Option<&'a Value>,
    pub(crate) captured_paths: Option<&'a Value>,
    pub(crate) allow_revision_mismatch: Option<&'a Value>,
    pub(crate) max_file_bytes: Option<&'a Value>,
}

impl<'a> CaptureContextProjection<'a> {
    pub(crate) fn project(value: &'a Value) -> Self {
        Self {
            head_revision: value.get("headRevision"),
            revision_side: value.get("revisionSide"),
            captured_files: value.get("capturedFiles"),
            captured_hashes: value.get("capturedHashes"),
            captured_line_counts: value.get("capturedLineCounts"),
            captured_paths: value.get("capturedPaths"),
            allow_revision_mismatch: value.get("allowRevisionMismatch"),
            max_file_bytes: value.get("maxFileBytes"),
        }
    }
}
