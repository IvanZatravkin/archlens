//! Expected values were recorded from `selectLines` and `maskNonCode` of the TypeScript.

use super::*;

const RS: &str = r##"fn a() {
    let s = "}";
    /* } /* nested } */ } */
    let c = '}'; let l: &'static str = r#"}"#;
}
fn b(x: [u8; 2]) -> u8;
fn c<T: Fn() -> u8>(t: T) {
    t();
}
"##;
const TS: &str = r#"export const f = (a: { x: number }): { y: string } => {
  return `${"}"} {`;
};
const g = (n) =>
  n
    .map((v) => v + 1)
    .join(",");
run("x", async () => {
  go();
});
function h(cb: () => void = () => {}) {
  cb();
}
it(wrap(function () {
  z();
}));
type T = (a: number) => void;
const e = "é𝄞"; const k = () => e
"#;

#[test]
fn selections_and_their_reasons_are_those_of_typescript() {
    let cases = [
        (r#"a.rs"#, RS, Some(r#"fn a"#), None, r#"1-5"#),
        (
            r#"a.rs"#,
            RS,
            Some(r#"fn b"#),
            None,
            r#"within "fn b" matches no brace-delimited block"#,
        ),
        (r#"a.rs"#, RS, Some(r#"fn c"#), None, r#"7-9"#),
        (
            r#"a.rs"#,
            RS,
            Some(r#"fn "#),
            None,
            r#"within "fn " matches 2 blocks, at lines 1, 7"#,
        ),
        (r#"a.rs"#, RS, Some(r#"fn c"#), Some(r#"t()"#), r#"8-8"#),
        (
            r#"a.rs"#,
            RS,
            None,
            Some(r#"}"#),
            r#"match "}" matches 8 places, at lines 2, 3, 3, 3, 4, 4, 5, 9 in the whole file"#,
        ),
        (
            r#"a.rs"#,
            RS,
            None,
            Some(r#"nothere"#),
            r#"match "nothere" matches nothing in the whole file"#,
        ),
        (r#"a.rs"#, RS, Some(r#""#), None, r#"within is empty"#),
        (r#"a.rs"#, RS, None, Some(r#""#), r#"match is empty"#),
        (r#"a.ts"#, TS, Some(r#"const f"#), None, r#"1-3"#),
        (r#"a.ts"#, TS, Some(r#"const g"#), None, r#"4-7"#),
        (r#"a.ts"#, TS, Some(r#"run("x""#), None, r#"8-10"#),
        (r#"a.ts"#, TS, Some(r#"function h"#), None, r#"11-13"#),
        (r#"a.ts"#, TS, Some(r#"it("#), None, r#"14-16"#),
        (
            r#"a.ts"#,
            TS,
            Some(r#"type T"#),
            None,
            r#"within "type T" matches no brace-delimited block"#,
        ),
        (r#"a.ts"#, TS, Some(r#"const k"#), None, r#"18-18"#),
        (
            r#"a.ts"#,
            TS,
            Some(r#"go()"#),
            None,
            r#"within "go()" matches no brace-delimited block"#,
        ),
        (
            r#"a.md"#,
            TS,
            Some(r#"x"#),
            None,
            r#"within needs a Rust, WGSL or TS/JS file; a.md is not one"#,
        ),
        (
            r#"a.ts"#,
            r#"function f() {
"#,
            Some(r#"function f"#),
            None,
            r#"within "function f": the block opened at line 1 never closes"#,
        ),
        (
            r#"A.TS"#,
            TS,
            Some(r#"function h"#),
            Some(r#"cb();"#),
            r#"12-12"#,
        ),
    ];
    for (file, text, within, matching, expected) in cases {
        let spec = SelectSpec {
            within,
            matching,
            matching_length: None,
        };
        let found = match select_lines(file, text, spec) {
            Ok(lines) => format!("{}-{}", lines.start_line, lines.end_line),
            Err(reason) => reason,
        };
        assert_eq!(
            found, expected,
            "{file} within {within:?} match {matching:?}"
        );
    }
}

#[test]
fn masking_keeps_utf16_offsets() {
    let masked = mask_non_code("a \"é𝄞\" /* b\nc */ d", ScanLanguage::Ecmascript);
    assert_eq!(masked, "a           \n     d");
}
