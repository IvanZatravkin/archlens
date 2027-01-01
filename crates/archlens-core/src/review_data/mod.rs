//! Records shared by review assembly and the producers of individual views.

pub(crate) mod connectors;
pub(crate) mod diagram;
pub(crate) mod runtime;
pub(crate) mod workspace;

use serde::ser::SerializeStruct;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Location {
    pub file: String,
    pub line: u32,
    pub end_line: u32,
    pub column: u32,
    pub end_column: Option<u32>,
    pub start: Option<u32>,
    pub end: Option<u32>,
}

/// TypeScript writes a location with `endColumn` in the order the compiler's location has, and one
/// without it in another.
impl Serialize for Location {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let len = 4 + [self.end_column, self.start, self.end]
            .iter()
            .flatten()
            .count();
        let mut out = serializer.serialize_struct("Location", len)?;
        out.serialize_field("file", &self.file)?;
        if let Some(end_column) = self.end_column {
            if let Some(start) = self.start {
                out.serialize_field("start", &start)?;
            }
            if let Some(end) = self.end {
                out.serialize_field("end", &end)?;
            }
            out.serialize_field("line", &self.line)?;
            out.serialize_field("column", &self.column)?;
            out.serialize_field("endLine", &self.end_line)?;
            out.serialize_field("endColumn", &end_column)?;
        } else {
            out.serialize_field("line", &self.line)?;
            out.serialize_field("endLine", &self.end_line)?;
            out.serialize_field("column", &self.column)?;
            if let Some(start) = self.start {
                out.serialize_field("start", &start)?;
            }
            if let Some(end) = self.end {
                out.serialize_field("end", &end)?;
            }
        }
        out.end()
    }
}
