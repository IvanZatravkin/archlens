// @feature review-picture-generation

/**
 * Bundled font: LiberationSans-Regular.ttf (Red Hat Liberation Fonts).
 * Licence: GPL-2.0-only WITH Font-exception-2.0 (see src/pictures/LiberationSans-LICENSE.txt).
 * Advance widths below are in 2048 units-per-em for ASCII 32..126 from LiberationSans-Regular.ttf,
 * quantized with FreeType 26.6 fixed-point rounding so layout stays pure and deterministic.
 */
export const FONT_FAMILY = 'Liberation Sans';
export const FONT_LICENCE = 'GPL-2.0-only WITH Font-exception-2.0 (Red Hat Liberation Fonts)';
const UNITS_PER_EM = 2048;
const DEFAULT_ADVANCE = 1139;
const ASCII_ADVANCES = (
    '569,569,727,1139,1139,1821,1366,391,682,682,797,1196,569,682,569,569,1139,1139,1139,1139,1139,1139,1139,1139,' +
    '1139,1139,569,569,1196,1196,1196,1139,2079,1366,1366,1479,1479,1366,1251,1593,1479,569,1024,1366,1139,1706,1479,' +
    '1593,1366,1593,1479,1366,1251,1479,1366,1933,1366,1366,1251,569,569,569,961,1139,682,1139,1139,1024,1139,1139,' +
    '569,1139,1139,455,455,1024,455,1706,1139,1139,1139,1139,682,1024,569,1139,1024,1479,1024,1024,1024,684,532,684,1196'
)
    .split(',')
    .map(Number);

// @topic png-canvas-raster
export function measureText(text: string, fontSize = 13): number {
    let total = 0;
    for (const ch of text) {
        const code = ch.charCodeAt(0);
        const adv = code >= 32 && code <= 126 ? ASCII_ADVANCES[code - 32]! : DEFAULT_ADVANCE;
        total += Math.round((adv * fontSize * 64) / UNITS_PER_EM) / 64;
    }
    return total;
}
