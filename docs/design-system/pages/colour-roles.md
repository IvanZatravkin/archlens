# Colour roles

Design rules: red marks faults only; viewers follow the system setting, light by default; diagrams
follow this guide. Values live only in `src/visual-language/tokens.ts`, which the build emits as
`--al-*` CSS variables. `data-theme="light"` or `"dark"` on `<html>` pins a theme for tests; the product sets none.

Each diagram gives hue to one meaning. A change diagram gives it to change state, and every meaning also has a
glyph, word or line style, so none depends on colour alone.

| Token | Means |
| --- | --- |
| `canvas`, `surface` | page background; lane, panel and code-row background |
| `ink` | text, arrows and data-movement markers |
| `ink-muted` | secondary text and text in faded elements |
| `line` | neutral outlines and same-thread calls |
| `untouched` | faded outlines of untouched context; decorative, never text |
| `focus` | hover, focus and selection rings only |
| `on-badge` | text on a filled badge |
| `added`, `modified`, `moved`, `removed` | change state, with "+", "~", "→" and "−" glyphs |
| `removed-fill` | fill of a removed box |
| `diff-add`, `diff-del` | added and removed line fills in code diffs |
| `fault` | a real fault in a before state, with "✕ fault"; never removed code or a frame |
| `caution` | an analysis limit such as a rejected or missing input, with "!" |
| `cat-1` … `cat-4` | categories in reference diagrams only |
| `heat-low`, `heat-mid`, `heat-high` | stepped timing or activity fills; the number is always printed |
| `dash-inferred`, `dash-authored` | dashed means inferred, dotted means authored without code; solid means resolved |

Stylelint and the ESLint colour rule (`pnpm run lint`) reject a colour literal anywhere else in `src/`, except the
legacy `src/atlas-viewer/` and `src/viewer/`, which are kept for comparison only.
