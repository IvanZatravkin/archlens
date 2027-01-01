//! Coordinates and fonts shared by report drawings and wire routing.

// @topic rect-geometry
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

// @topic rect-geometry
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

// @topic svg-diagram-drawing
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TextClass {
    Lane,
    Caption,
    Note,
    Title,
    Sub,
    Ref,
    Label,
    Badge,
}

impl TextClass {
    pub const ALL: [TextClass; 8] = [
        Self::Lane,
        Self::Caption,
        Self::Note,
        Self::Title,
        Self::Sub,
        Self::Ref,
        Self::Label,
        Self::Badge,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Lane => "lane",
            Self::Caption => "caption",
            Self::Note => "note",
            Self::Title => "title",
            Self::Sub => "sub",
            Self::Ref => "ref",
            Self::Label => "label",
            Self::Badge => "badge",
        }
    }
}

// @topic svg-diagram-drawing
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PictureFont {
    pub size: u32,
    pub weight: u32,
    pub mono: bool,
}

// @topic svg-diagram-drawing
/// `PICTURE_FONTS[cls]`.
pub const fn picture_font(cls: TextClass) -> PictureFont {
    let (size, weight, mono) = match cls {
        TextClass::Lane => (15, 600, false),
        TextClass::Caption => (13, 400, false),
        TextClass::Note => (12, 400, false),
        TextClass::Title => (14, 600, false),
        TextClass::Sub => (13, 400, false),
        TextClass::Ref => (11, 400, true),
        TextClass::Label => (12, 400, true),
        TextClass::Badge => (11, 700, false),
    };
    PictureFont { size, weight, mono }
}
