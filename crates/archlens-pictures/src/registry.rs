//! The view list binds each private implementation to its typed facts and
//! publishes the same operations for callers with already-decoded inputs.

use crate::draw::RenderedPicture;

type Renderer<F> = fn(&F) -> Result<RenderedPicture, String>;

pub(crate) enum Drawings<F> {
    TextOnly,
    Techniques {
        names: &'static [&'static str],
        select: fn(&str) -> Option<Renderer<F>>,
    },
}

impl<F> Drawings<F> {
    pub(crate) const fn names(&self) -> &'static [&'static str] {
        match self {
            Self::TextOnly => &[],
            Self::Techniques { names, .. } => names,
        }
    }

    pub(crate) fn renderer(&self, technique: &str) -> Option<Renderer<F>> {
        match self {
            Self::TextOnly => None,
            Self::Techniques { select, .. } => select(technique),
        }
    }
}

macro_rules! drawings {
    ($($name:literal => $draw:expr),+ $(,)?) => {
        $crate::registry::Drawings::Techniques {
            names: &[$($name),+],
            select: |technique| {
                #[deny(unreachable_patterns)]
                match technique {
                    $($name => Some($draw),)+
                    _ => None,
                }
            },
        }
    };
}

// Each view declares the replay operations exposed from its private modules.
macro_rules! replay {
    ($($part:ident::$func:ident($($arg:ident: $ty:ty),* $(,)?) -> $out:ty;)+) => {
        macro_rules! export_replay {
            ($owner:ident) => {
                $(pub use self::$owner::$part::$func;)+
            };
        }
        pub(super) use export_replay;
    };
}

macro_rules! views {
    ($($module:ident $variant:ident $id:literal,)+) => {
        use archlens_core::model::ReviewViewsData;
        use archlens_core::workspace::folders::FolderResolver;
        use $crate::draw::RenderedPicture;
        use $crate::model::{CardBundle, PictureRenderResult, ViewBuildInput};
        use $crate::verify::PngSize;

        pub mod types {
            $(pub use super::$module::types::*;)+
        }
        $($module::export_replay!($module);)+

        #[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
        pub enum ViewId {
            $(#[serde(rename = $id)] $variant,)+
        }

        #[derive(Clone, Debug)]
        pub enum ViewFacts {
            $($variant(Box<$module::Facts>),)+
        }

        impl ViewFacts {
            pub fn encode_text(&self) -> String {
                match self {
                    $(Self::$variant(facts) => $module::encode_text(facts),)+
                }
            }

            pub fn encode_cards(&self) -> CardBundle {
                match self {
                    $(Self::$variant(facts) => $module::encode_cards(facts),)+
                }
            }

            pub fn verify(
                &self,
                text: &str,
                cards: &CardBundle,
                render: Option<&PictureRenderResult>,
                png_size: Option<PngSize>,
            ) -> Result<(), String> {
                match self {
                    $(Self::$variant(facts) => $module::verify(facts, text, cards, render, png_size),)+
                }
            }
        }

        #[derive(Clone, Copy, Debug)]
        pub struct ViewRegistryEntry {
            kind: ViewId,
            pub id: &'static str,
            pub description: &'static str,
            pub default_output: Option<&'static str>,
            pub has_text: bool,
            pub has_cards: bool,
            pub default_technique: Option<&'static str>,
            pub techniques: &'static [&'static str],
            pub interactive_tab: Option<&'static str>,
        }

        pub const PICTURE_REGISTRY: [ViewRegistryEntry; [$($id),+].len()] = [$({
            let techniques = $module::DRAWINGS.names();
            ViewRegistryEntry {
                kind: ViewId::$variant,
                id: $id,
                description: $module::DESCRIPTION,
                default_output: Some("text"),
                has_text: true,
                has_cards: true,
                default_technique: techniques.first().copied(),
                techniques,
                interactive_tab: $module::INTERACTIVE_TAB,
            }
        }),+];

        pub fn view_entry(view_id: &str) -> Option<&'static ViewRegistryEntry> {
            #[deny(unreachable_patterns)]
            match view_id {
                $($id => Some(&PICTURE_REGISTRY[ViewId::$variant as usize]),)+
                _ => None,
            }
        }

        impl ViewRegistryEntry {
            pub fn available(&self, data: &ReviewViewsData) -> bool {
                match self.kind {
                    $(ViewId::$variant => $module::available(data),)+
                }
            }

            pub fn example(&self) -> &'static str {
                match self.kind {
                    $(ViewId::$variant => $module::EXAMPLE,)+
                }
            }

            pub fn build_facts(
                &self,
                input: &ViewBuildInput<'_>,
                folders: &FolderResolver,
            ) -> Result<ViewFacts, String> {
                match self.kind {
                    $(ViewId::$variant => $module::build(input, folders)
                        .map(Box::new).map(ViewFacts::$variant),)+
                }
            }

            pub fn decode_facts(
                &self,
                value: &serde_json::Value,
            ) -> Result<ViewFacts, serde_json::Error> {
                match self.kind {
                    $(ViewId::$variant => serde::Deserialize::deserialize(value).map(ViewFacts::$variant),)+
                }
            }

            pub(crate) fn draw(
                &self,
                facts: &ViewFacts,
                technique: &str,
            ) -> Result<RenderedPicture, String> {
                match self.kind {
                    $(ViewId::$variant => {
                        let render = $module::DRAWINGS.renderer(technique).ok_or_else(|| format!(
                            "Unknown technique {technique} for {}; available: {}", self.id, self.techniques.join(", ")
                        ))?;
                        let ViewFacts::$variant(facts) = facts else {
                            return Err(format!("View {} cannot draw another view's facts", self.id));
                        };
                        render(facts)
                    })+
                }
            }
        }
    };
}
