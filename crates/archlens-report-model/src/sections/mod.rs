//! Serializable report sections and their shared order.
//! @feature checked-change-reports

const fn ranked<T: Copy, const N: usize>(entries: [(usize, T); N]) -> [T; N] {
    let mut order = [entries[0].1; N];
    let mut seen = [false; N];
    let mut i = 0;
    while i < N {
        let (rank, entry) = entries[i];
        assert!(!seen[rank], "duplicate report section rank");
        seen[rank] = true;
        order[rank] = entry;
        i += 1;
    }
    order
}

#[macro_export]
macro_rules! with_sections {
    ($emit:ident) => {
        $emit! {
            illustration Illustration illustration "illustration" BeforePictures 5 5,
            frame Frame frame "frame" BeforePictures 0 4,
            timings Timings timings "timings" AfterPictures 1 0,
            bars Bars bar_picture "barPicture" AfterPictures 3 1,
            outcomes Outcomes outcomes "outcomes" AfterPictures 2 2,
            crates Crates crates "crates" AfterPictures 4 3,
        }
    };
}

mod bars {
    pub(super) mod model;
}
mod crates {
    pub(super) mod model;
}
mod frame {
    pub(super) mod model;
}
mod illustration {
    pub(super) mod model;
}
mod outcomes {
    pub(super) mod model;
}
mod timings {
    pub(super) mod model;
}

macro_rules! sections {
    ($($module:ident $variant:ident $field:ident $key:literal $place:ident $check:literal $wire:literal,)+) => {
        pub(crate) mod models {
            $(pub use super::$module::model::*;)+
        }
        pub use models::*;

        #[derive(Clone, Copy, PartialEq, Eq)]
        pub enum Section {
            $($variant,)+
        }

        #[derive(Clone, Copy, PartialEq, Eq)]
        pub enum Placement {
            BeforePictures,
            AfterPictures,
        }

        #[derive(Clone, Debug, Default, PartialEq, serde::Deserialize)]
        pub struct Sections {
            $(#[serde(rename = $key)]
            pub $field: Option<$variant>,)+
        }

        impl Section {
            pub const PAGE: &[Self] = &[$(Self::$variant),+];
            pub const CHECK: &[Self] = &ranked([$(($check, Self::$variant)),+]);
            pub const WIRE: &[Self] = &ranked([$(($wire, Self::$variant)),+]);

            pub const fn key(self) -> &'static str {
                match self {
                    $(Self::$variant => $key,)+
                }
            }

            #[deny(unreachable_patterns)]
            pub fn has_key(key: &str) -> bool {
                matches!(key, $($key)|+)
            }
        }

        impl Sections {
            pub fn attach_art(
                &mut self,
                load: &mut ArtLoader<'_>,
            ) -> Result<(), crate::doc::ReportFileError> {
                $(if let Some(value) = &mut self.$field {
                    $module::model::attach_art(value, load)?;
                })+
                Ok(())
            }

            pub fn present(&self) -> impl Iterator<Item = Section> {
                [$(
                    self.$field.as_ref().map(|_| Section::$variant),
                )+].into_iter().flatten()
            }

            pub fn query_only(&self) -> bool {
                self.present().eq([Section::Bars])
            }

            /// Bars aside, the page holds only the author's illustration.
            pub fn only_illustration_beside_bars(&self) -> bool {
                self.present()
                    .filter(|&section| section != Section::Bars)
                    .eq([Section::Illustration])
            }
        }

        impl serde::Serialize for Sections {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                use serde::ser::SerializeMap;
                let mut map = serializer.serialize_map(None)?;
                for section in Section::WIRE {
                    match section {
                        $(Section::$variant => {
                            if let Some(value) = &self.$field {
                                map.serialize_entry($key, value)?;
                            }
                        })+
                    }
                }
                map.end()
            }
        }
    };
}

pub(in crate::sections) fn empty_art<T>(
    _: &mut T,
    _: &mut ArtLoader<'_>,
) -> Result<(), crate::doc::ReportFileError> {
    Ok(())
}

crate::with_sections!(sections);
