/**
 * The only place an ArchLens diagram colour value is written (adopted guide, 25 Nov 2026).
 * Light is the default; dark follows the system unless `data-theme` pins a theme.
 * This module imports nothing so browser bundles, build scripts and agent pictures can all read it.
 */
export const light = {
    canvas: '#ffffff',
    surface: '#f4f6f8',
    ink: '#1b1f24',
    inkMuted: '#57606a',
    line: '#808a95',
    untouched: '#c4cbd3',
    focus: '#1b1f24',
    onBadge: '#ffffff',
    added: '#28744a',
    modified: '#093995',
    moved: '#8258aa',
    removed: '#5b646f',
    removedFill: '#fcdbb7',
    fault: '#b71c0e',
    caution: '#8a6d00',
    diffAdd: '#e6ffec',
    diffDel: '#f1e8d5',
    cat1: '#0e3a7b',
    cat2: '#3b7759',
    cat3: '#776a90',
    cat4: '#3a4204',
    heatLow: '#eaedf0',
    heatMid: '#b0b8c1',
    heatHigh: '#7e8893',
} as const;

// @topic visual-color-tokens
export type ColourToken = keyof typeof light;

export const dark: Record<ColourToken, string> = {
    canvas: '#0c1421',
    surface: '#131f30',
    ink: '#e5eef9',
    inkMuted: '#a1b2c8',
    line: '#7d8ea3',
    untouched: '#33445a',
    focus: '#e5eef9',
    onBadge: '#0c1421',
    added: '#a2e694',
    modified: '#32a5fb',
    moved: '#d4b4f8',
    removed: '#aeb9c4',
    removedFill: '#543a19',
    fault: '#f17070',
    caution: '#f0b44c',
    diffAdd: '#12341f',
    diffDel: '#3a3022',
    cat1: '#24abe8',
    cat2: '#b0efcc',
    cat3: '#fbccfb',
    cat4: '#649406',
    heatLow: '#182231',
    heatMid: '#39495f',
    heatHigh: '#596c86',
};

/** SVG `stroke-dasharray` values; the same in both themes. */
export const dashes = { inferred: '6 4', authored: '1.5 3.5' } as const;

// @topic visual-color-tokens
/** `inkMuted` → `--al-ink-muted`, `cat1` → `--al-cat-1`. */
export function cssVariableName(token: string): string {
    return '--al-' + token.replace(/[A-Z0-9]/g, (ch) => '-' + ch.toLowerCase());
}

function declarations(values: Record<string, string>): string {
    return Object.entries(values)
        .map(([token, value]) => `${cssVariableName(token)}:${value};`)
        .join('');
}

// @topic visual-color-tokens
/** The light `:root` block, the system-dark block and the pinned-dark block, in cascade order. */
export function tokenCss(): string {
    const dashDeclarations = declarations({ dashInferred: dashes.inferred, dashAuthored: dashes.authored });
    return [
        `:root{${declarations(light)}${dashDeclarations}}`,
        `@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){${declarations(dark)}}}`,
        `:root[data-theme="dark"]{${declarations(dark)}}`,
    ].join('\n');
}
