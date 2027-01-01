use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
pub(super) struct Case {
    pub(super) id: String,
    pub(super) seam: String,
    pub(super) args: Vec<Value>,
    /// The folder labels TypeScript had already been asked for on this report.
    #[serde(default)]
    pub(super) warm: Vec<(String, Option<u32>)>,
}

pub(super) enum Fail {
    /// The function refused, as TypeScript would by throwing.
    Thrown(String),
    /// The case could not be put to the function.
    #[cfg(feature = "any-adapter")]
    Harness(String),
}

impl From<String> for Fail {
    fn from(message: String) -> Self {
        Fail::Thrown(message)
    }
}

pub(super) struct Answer {
    pub(super) result: Value,
    /// The first argument after the call, for functions that change it.
    pub(super) after: Option<Value>,
}

impl From<Value> for Answer {
    fn from(result: Value) -> Self {
        Answer {
            result,
            after: None,
        }
    }
}

pub(super) type Outcome = Result<Answer, Fail>;
