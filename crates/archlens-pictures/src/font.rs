//! Mirrors `src/pictures/font.ts`.
//!
//! Bundled font: LiberationSans-Regular.ttf (Red Hat Liberation Fonts).
//! Licence: GPL-2.0-only WITH Font-exception-2.0 (see src/pictures/LiberationSans-LICENSE.txt).
//! Advance widths are in 2048 units per em for ASCII 32..126, quantized with FreeType 26.6
//! fixed-point rounding so layout stays pure and deterministic.

use archlens_core::js::math_round;

pub const FONT_FAMILY: &str = "Liberation Sans";
pub const FONT_LICENCE: &str = "GPL-2.0-only WITH Font-exception-2.0 (Red Hat Liberation Fonts)";
const UNITS_PER_EM: f64 = 2048.0;
const DEFAULT_ADVANCE: u16 = 1139;
#[rustfmt::skip]
const ASCII_ADVANCES: [u16; 95] = [
    569, 569, 727, 1139, 1139, 1821, 1366, 391, 682, 682, 797, 1196, 569, 682, 569, 569,
    1139, 1139, 1139, 1139, 1139, 1139, 1139, 1139, 1139, 1139, 569, 569, 1196, 1196, 1196, 1139,
    2079, 1366, 1366, 1479, 1479, 1366, 1251, 1593, 1479, 569, 1024, 1366, 1139, 1706, 1479, 1593,
    1366, 1593, 1479, 1366, 1251, 1479, 1366, 1933, 1366, 1366, 1251, 569, 569, 569, 961, 1139,
    682, 1139, 1139, 1024, 1139, 1139, 569, 1139, 1139, 455, 455, 1024, 455, 1706, 1139, 1139,
    1139, 1139, 682, 1024, 569, 1139, 1024, 1479, 1024, 1024, 1024, 684, 532, 684, 1196,
];

// @topic png-canvas-raster
/// The width of `text` in pixels. TypeScript's default `font_size` is 13.
pub fn measure_text(text: &str, font_size: f64) -> f64 {
    let mut total = 0.0;
    for ch in text.chars() {
        let advance = match ch {
            ' '..='~' => ASCII_ADVANCES[ch as usize - 32],
            _ => DEFAULT_ADVANCE,
        };
        total += math_round(f64::from(advance) * font_size * 64.0 / UNITS_PER_EM) / 64.0;
    }
    total
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn widths_are_what_typescript_measures() {
        let ascii: String = (' '..='~').collect();
        // Size, width of all of ASCII 32..126, width of one character outside it.
        for (size, all, other) in [
            (9.0, 450.359375, 5.0),
            (10.0, 500.671875, 5.5625),
            (11.0, 550.890625, 6.125),
            (12.0, 600.703125, 6.671875),
            (13.0, 650.890625, 7.234375),
            (16.0, 801.453125, 8.90625),
        ] {
            assert_eq!(measure_text(&ascii, size), all, "{size}");
            for text in ["é", "𝄞", "\u{7f}", "\n"] {
                assert_eq!(measure_text(text, size), other, "{size} {text:?}");
            }
        }
    }
}
