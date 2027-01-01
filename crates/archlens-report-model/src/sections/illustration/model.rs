use crate::doc::ReportFileError;
use crate::records::ResolvedAnchor;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

pub type ArtLoader<'a> = dyn FnMut(&str, usize) -> Result<AuthorPng, ReportFileError> + 'a;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Illustration {
    pub content: IllustrationRows<FrameSource>,
    #[serde(default, skip_serializing_if = "IndexMap::is_empty")]
    art: IndexMap<String, AuthorPng>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", bound(deserialize = "S: Deserialize<'de>"))]
pub struct IllustrationRows<S> {
    pub credit: String,
    #[serde(default)]
    pub rows: Vec<IllustrationRow<S>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", bound(deserialize = "S: Deserialize<'de>"))]
pub struct IllustrationRow<S> {
    pub mode: IllustrationMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crop: Option<[u32; 4]>,
    #[serde(default)]
    pub frames: Vec<IllustrationFrame<S>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<IllustrationNote>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum IllustrationMode {
    Steps,
    Compare,
    Cards,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IllustrationNote {
    pub title: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IllustrationFrame<S> {
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub png: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alt: Option<String>,
    pub caption: String,
    pub source: S,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub facts: Vec<CardFact>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardFact {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub fault: bool,
    pub change: FactChange,
}

fn is_false(value: &bool) -> bool {
    !value
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FactChange {
    Same,
    Changed,
    New,
    Missing,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameSource {
    pub panel_id: String,
    pub first: ResolvedAnchor,
    pub excerpt: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorPng {
    pub width: u32,
    pub height: u32,
    pub base64: String,
}

impl Illustration {
    pub fn new(content: IllustrationRows<FrameSource>) -> Self {
        Self {
            content,
            art: IndexMap::new(),
        }
    }
    pub fn image(&self, name: &str) -> Option<&AuthorPng> {
        self.art.get(name)
    }
}

mod art;
pub(in crate::sections) use art::attach_art;

// @topic path-safety-normalization
pub fn valid_png_name(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".png") else {
        return false;
    };
    !stem.is_empty()
        && stem
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
