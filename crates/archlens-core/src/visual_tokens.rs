//! Single source of ArchLens light/dark visual tokens, SVG dash arrays, and CSS variable blocks.
//! Mirrors `src/visual-language/tokens.ts` verbatim.

// @topic visual-color-tokens
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Palette {
    pub canvas: &'static str,
    pub surface: &'static str,
    pub ink: &'static str,
    pub ink_muted: &'static str,
    pub line: &'static str,
    pub untouched: &'static str,
    pub focus: &'static str,
    pub on_badge: &'static str,
    pub added: &'static str,
    pub modified: &'static str,
    pub moved: &'static str,
    pub removed: &'static str,
    pub removed_fill: &'static str,
    pub fault: &'static str,
    pub caution: &'static str,
    pub diff_add: &'static str,
    pub diff_del: &'static str,
    pub cat1: &'static str,
    pub cat2: &'static str,
    pub cat3: &'static str,
    pub cat4: &'static str,
    pub heat_low: &'static str,
    pub heat_mid: &'static str,
    pub heat_high: &'static str,
}

pub const LIGHT: Palette = Palette {
    canvas: "#ffffff",
    surface: "#f4f6f8",
    ink: "#1b1f24",
    ink_muted: "#57606a",
    line: "#808a95",
    untouched: "#c4cbd3",
    focus: "#1b1f24",
    on_badge: "#ffffff",
    added: "#28744a",
    modified: "#093995",
    moved: "#8258aa",
    removed: "#5b646f",
    removed_fill: "#fcdbb7",
    fault: "#b71c0e",
    caution: "#8a6d00",
    diff_add: "#e6ffec",
    diff_del: "#f1e8d5",
    cat1: "#0e3a7b",
    cat2: "#3b7759",
    cat3: "#776a90",
    cat4: "#3a4204",
    heat_low: "#eaedf0",
    heat_mid: "#b0b8c1",
    heat_high: "#7e8893",
};

pub const DARK: Palette = Palette {
    canvas: "#0c1421",
    surface: "#131f30",
    ink: "#e5eef9",
    ink_muted: "#a1b2c8",
    line: "#7d8ea3",
    untouched: "#33445a",
    focus: "#e5eef9",
    on_badge: "#0c1421",
    added: "#a2e694",
    modified: "#32a5fb",
    moved: "#d4b4f8",
    removed: "#aeb9c4",
    removed_fill: "#543a19",
    fault: "#f17070",
    caution: "#f0b44c",
    diff_add: "#12341f",
    diff_del: "#3a3022",
    cat1: "#24abe8",
    cat2: "#b0efcc",
    cat3: "#fbccfb",
    cat4: "#649406",
    heat_low: "#182231",
    heat_mid: "#39495f",
    heat_high: "#596c86",
};

pub const DASH_INFERRED: &str = "6 4";
pub const DASH_AUTHORED: &str = "1.5 3.5";

impl Palette {
    pub fn entries(&self) -> [(&'static str, &'static str); 24] {
        [
            ("canvas", self.canvas),
            ("surface", self.surface),
            ("ink", self.ink),
            ("inkMuted", self.ink_muted),
            ("line", self.line),
            ("untouched", self.untouched),
            ("focus", self.focus),
            ("onBadge", self.on_badge),
            ("added", self.added),
            ("modified", self.modified),
            ("moved", self.moved),
            ("removed", self.removed),
            ("removedFill", self.removed_fill),
            ("fault", self.fault),
            ("caution", self.caution),
            ("diffAdd", self.diff_add),
            ("diffDel", self.diff_del),
            ("cat1", self.cat1),
            ("cat2", self.cat2),
            ("cat3", self.cat3),
            ("cat4", self.cat4),
            ("heatLow", self.heat_low),
            ("heatMid", self.heat_mid),
            ("heatHigh", self.heat_high),
        ]
    }
}

// @topic visual-color-tokens
/// `inkMuted` -> `--al-ink-muted`, `cat1` -> `--al-cat-1`.
pub fn css_variable_name(token: &str) -> String {
    let mut out = String::with_capacity(token.len() + 8);
    out.push_str("--al-");
    for ch in token.chars() {
        if ch.is_ascii_uppercase() || ch.is_ascii_digit() {
            out.push('-');
            out.push(ch.to_ascii_lowercase());
        } else {
            out.push(ch);
        }
    }
    out
}

fn declarations(entries: &[(&str, &str)]) -> String {
    let mut out = String::new();
    for (token, value) in entries {
        out.push_str(&css_variable_name(token));
        out.push(':');
        out.push_str(value);
        out.push(';');
    }
    out
}

// @topic visual-color-tokens
/// Light `:root`, system-dark, and pinned-dark CSS variable blocks, matching `tokenCss()`.
pub fn token_css() -> String {
    let light_decls = declarations(&LIGHT.entries());
    let dash_decls = declarations(&[
        ("dashInferred", DASH_INFERRED),
        ("dashAuthored", DASH_AUTHORED),
    ]);
    let dark_decls = declarations(&DARK.entries());
    format!(
        ":root{{{light_decls}{dash_decls}}}\n@media (prefers-color-scheme:dark){{:root:not([data-theme=\"light\"]){{{dark_decls}}}}}\n:root[data-theme=\"dark\"]{{{dark_decls}}}"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn css_variable_names_and_blocks_match_ts() {
        assert_eq!(css_variable_name("inkMuted"), "--al-ink-muted");
        assert_eq!(css_variable_name("cat1"), "--al-cat-1");
        assert_eq!(css_variable_name("dashInferred"), "--al-dash-inferred");
        let css = token_css();
        assert!(css.starts_with(":root{--al-canvas:#ffffff;"));
        assert!(css.contains("--al-dash-inferred:6 4;--al-dash-authored:1.5 3.5;"));
        assert!(css.contains(":root[data-theme=\"dark\"]{--al-canvas:#0c1421;"));
    }
}
