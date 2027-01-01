use super::{Highlighter, language_for_path};

#[test]
fn matches_highlight_js() {
    let cases: Vec<(String, String, String)> =
        serde_json::from_str(include_str!("expected.json")).expect("recorded cases");
    let mut highlighter = Highlighter::default();
    for (language, code, expected) in cases {
        let value = highlighter
            .highlight(&language, &code)
            .expect("patterns run");
        assert_eq!(value, expected, "{language}: {code:?}");
    }
}

// Expected values recorded from html.ts's `highlighter`.
#[test]
fn lines_close_and_reopen_spans() {
    let mut highlighter = Highlighter::default();
    assert_eq!(
        highlighter
            .highlight_lines("a.js", "/* a\r\n b */\nx")
            .expect("patterns run"),
        [
            "<span class=\"hljs-comment\">/* a</span>",
            "<span class=\"hljs-comment\"> b */</span>",
            "x",
        ]
    );
    assert_eq!(
        highlighter
            .highlight_lines("a.txt", "<'\">\r\n\r")
            .expect("no language"),
        ["&lt;'&quot;&gt;", "\r"]
    );
}

#[test]
fn language_follows_the_text_after_the_last_dot() {
    assert_eq!(language_for_path("a/b.d.mts"), Some("typescript"));
    assert_eq!(language_for_path("md"), Some("markdown"));
    assert_eq!(language_for_path("a.TS"), None);
}

#[test]
fn runaway_backtracking_is_an_error() {
    // The backreference keeps the whole pattern on the backtracking engine.
    let pattern = super::pattern::Pattern::new(r"(x+x+)+\1y", false, false, false).expect("valid");
    assert!(pattern.find(&format!("{}!y", "x".repeat(60)), 0).is_err());
}
