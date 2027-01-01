//! Expected values are what Node 24 prints for the same inputs.
use super::numbers::{
    math_round, number_to_string, to_exponential, to_fixed, to_js_string, to_number,
};
use super::parse::json_parse;
use super::paths::{
    node_fs_error, path_basename, path_dirname, path_join, path_normalize, path_resolve,
};
use super::stringify::{json_stringify, json_stringify_pretty, to_js_json_string};
use super::strings::{js_cmp, js_trim, to_lower_case, utf16_len, utf16_slice};
use super::{cmp_ci, collapse_space};
use serde_json::Value;
use std::cmp::Ordering;
use std::io::ErrorKind;

#[test]
fn strings_follow_utf16_and_javascript_whitespace() {
    assert_eq!(utf16_len("é𝄞"), 3);
    assert_eq!(utf16_slice("a𝄞bc", -3, None), "\u{fffd}bc");
    assert_eq!(utf16_slice("abc", 2, Some(1)), "");
    // U+1D11E is a surrogate pair, so it sorts before U+FF21.
    assert_eq!(js_cmp("𝄞", "Ａ"), Ordering::Less);
    assert_eq!(js_trim("\u{feff}\u{a0} x\u{85} \n"), "x\u{85}");
    for (input, lower) in [
        ("ABCİ", "abci̇"),
        ("ΟΔΟΣ", "οδος"),
        ("Σ", "σ"),
        ("ΑΣ.Β", "ασ.β"),
    ] {
        assert_eq!(to_lower_case(input), lower);
    }
}

#[test]
fn case_insensitive_order_uses_original_javascript_tie_break() {
    assert_eq!(cmp_ci("A", "a"), Ordering::Less);
    assert_eq!(cmp_ci("a", "A"), Ordering::Greater);
}

#[test]
fn collapsed_javascript_whitespace_trims_edges_and_preserves_u0085() {
    assert_eq!(
        collapse_space("\u{feff}\u{a0}left\t\nmiddle\u{2028}right\u{feff}"),
        "left middle right"
    );
    assert_eq!(collapse_space("left\u{85}right"), "left\u{85}right");
}

#[test]
fn parsed_numbers_and_keys_are_those_javascript_would_hold() {
    let read = json_parse(r#"{"b":1.0,"2":-0,"a":[9007199254740993]}"#).unwrap();
    assert_eq!(read.to_string(), r#"{"2":0,"b":1,"a":[9007199254740992]}"#);
}

/// One input for each thing `serde_json` refuses or reads differently.
#[test]
fn parsing_agrees_with_javascript_on_either_path() {
    let deep = format!("{}{}", "[".repeat(200), "]".repeat(200));
    for (input, printed) in [
        (r#""\ud800""#, "\"\u{fffd}\""),
        ("[1e999]", "[null]"),
        (r#"{"a":1,"b":2,"a":3}"#, r#"{"a":3,"b":2}"#),
        (
            r#"{"o":{"b":1,"10":2,"2":3}}"#,
            r#"{"o":{"2":3,"10":2,"b":1}}"#,
        ),
        (&deep, &deep),
    ] {
        assert_eq!(json_parse(input).unwrap().to_string(), printed);
    }
}

#[test]
fn numbers_print_as_javascript_does() {
    let plain = [-0.0, 1e21, 1e-7, 0.1 + 0.2, 100.0, f64::NEG_INFINITY];
    assert_eq!(
        plain.map(number_to_string),
        [
            "0",
            "1e+21",
            "1e-7",
            "0.30000000000000004",
            "100",
            "-Infinity"
        ]
    );
    let fixed = [
        (0.125, 2),
        (2.5, 0),
        (-2.5, 0),
        (1.005, 2),
        (-1e-7, 2),
        (-0.0, 2),
        (1.45, 1),
    ];
    assert_eq!(
        fixed.map(|(x, d)| to_fixed(x, d)),
        ["0.13", "3", "-3", "1.00", "-0.00", "0.00", "1.4"]
    );
    let exponential = [
        (25.0, 0),
        (0.125, 1),
        (-2.5, 0),
        (0.0, 2),
        (123456.0, 2),
        (9.995, 2),
    ];
    assert_eq!(
        exponential.map(|(x, d)| to_exponential(x, Some(d))),
        ["3e+1", "1.3e-1", "-3e+0", "0.00e+0", "1.23e+5", "9.99e+0"]
    );
    assert_eq!(to_exponential(123456.0, None), "1.23456e+5");
    let rounded = [
        2.5,
        -2.5,
        -0.4,
        0.49999999999999994,
        -1.5,
        4503599627370497.0,
    ];
    assert_eq!(
        rounded.map(|x| format!("{:?}", math_round(x))),
        ["3.0", "-2.0", "-0.0", "0.0", "-1.0", "4503599627370497.0"]
    );
}

#[test]
fn values_convert_to_strings_as_string_does() {
    for (json, text) in [
        ("null", "null"),
        ("true", "true"),
        ("-0.0", "0"),
        ("1e21", "1e+21"),
        (r#""a""#, "a"),
        ("[1,null,[2,[null,null]],{}]", "1,,2,,,[object Object]"),
        ("[null]", ""),
        (r#"{"a":1}"#, "[object Object]"),
    ] {
        assert_eq!(to_js_string(&json_parse(json).unwrap()), text, "{json}");
    }
}

#[test]
fn text_converts_to_numbers_as_number_does() {
    for (text, number) in [
        ("", 0.0),
        ("  \u{feff}\n", 0.0),
        ("\u{a0} 12 ", 12.0),
        ("0x10", 16.0),
        ("0X1f", 31.0),
        ("0o17", 15.0),
        ("0b101", 5.0),
        ("0x20000000000001", 9007199254740992.0),
        ("017", 17.0),
        ("1e2", 100.0),
        ("+.5", 0.5),
        ("5.", 5.0),
        ("-0", -0.0),
        ("+Infinity", f64::INFINITY),
        ("-Infinity", f64::NEG_INFINITY),
    ] {
        assert_eq!(to_number(text).to_bits(), number.to_bits(), "{text:?}");
    }
    for text in [
        "\u{85}12", "-0x10", "0x", "0x+1", "inf", "infinity", "NaN", "1_000", "1e", ".", "e5",
        "12px",
    ] {
        assert!(to_number(text).is_nan(), "{text:?}");
    }
}

#[test]
fn base_names_are_what_node_posix_gives() {
    for (path, base) in [
        ("", ""),
        ("//", ""),
        ("a/", "a"),
        ("/a/b//", "b"),
        ("a/b.ts", "b.ts"),
        ("..", ".."),
        (r"a\b", r"a\b"),
    ] {
        assert_eq!(path_basename(path), base, "{path:?}");
    }
}

#[test]
fn integer_like_keys_come_first() {
    let text =
        r#"{"b":1,"10":1,"2":1,"-1":1,"01":1,"4294967294":1,"4294967295":1,"1.5":1,"0":1,"a":1}"#;
    let Value::Object(map) = json_parse(text).unwrap() else {
        panic!("an object");
    };
    assert_eq!(
        map.keys().collect::<Vec<_>>(),
        [
            "0",
            "2",
            "10",
            "4294967294",
            "b",
            "-1",
            "01",
            "4294967295",
            "1.5",
            "a"
        ]
    );
}

#[test]
fn stringify_matches_with_and_without_indent() {
    let value: Value = serde_json::from_str(
            "{\"b\":[1,{}],\"2\":\"\u{2028}\u{7f}\\u0001\\b\",\"a\":[],\"1\":-0.0,\"n\":1e21,\"f\":1e-7}",
        )
        .unwrap();
    assert_eq!(
        json_stringify(&value),
        "{\"1\":0,\"2\":\"\u{2028}\u{7f}\\u0001\\b\",\"b\":[1,{}],\"a\":[],\"n\":1e+21,\"f\":1e-7}"
    );
    assert_eq!(
        json_stringify_pretty(&value, 2),
        "{\n  \"1\": 0,\n  \"2\": \"\u{2028}\u{7f}\\u0001\\b\",\n  \"b\": [\n    1,\n    {}\n  ],\n  \"a\": [],\n  \"n\": 1e+21,\n  \"f\": 1e-7\n}"
    );
}

#[test]
fn parse_errors_are_worded_as_v8_words_them() {
    let at = |what: &str, pos: usize, line: usize, column: usize| {
        format!("{what} in JSON at position {pos} (line {line} column {column})")
    };
    let token =
        |t: &str, context: &str| format!("Unexpected token '{t}', {context} is not valid JSON");
    let end = "Unexpected end of JSON input".to_string();
    let name = "Expected property name or '}'";
    let value = "Expected ',' or '}' after property value";
    let after = "Unexpected non-whitespace character after JSON";
    let cases = [
        ("   ", end.clone()),
        ("tru", end.clone()),
        ("\"\\", end),
        ("{", at(name, 1, 1, 2)),
        ("{\r\n\r\n x}", at(name, 6, 3, 2)),
        ("{\r\r x}", at(name, 4, 3, 2)),
        ("{\"a\" 1}", at("Expected ':' after property name", 5, 1, 6)),
        (
            "{\"a\":1,}",
            at("Expected double-quoted property name", 7, 1, 8),
        ),
        ("{\"a\":1 \"b\":2}", at(value, 7, 1, 8)),
        ("{\n\"a\": 1\n \"b\"}", at(value, 10, 3, 2)),
        (
            "[1 2]",
            at("Expected ',' or ']' after array element", 3, 1, 4),
        ),
        ("\"abc", at("Unterminated string", 4, 1, 5)),
        (
            "\"a\u{1}\"",
            at("Bad control character in string literal", 2, 1, 3),
        ),
        ("\"\\q\"", at("Bad escaped character", 2, 1, 3)),
        ("\"\\u12G4\"", at("Bad Unicode escape", 5, 1, 6)),
        ("-x", at("No number after minus sign", 1, 1, 2)),
        ("1.x", at("Unterminated fractional number", 2, 1, 3)),
        ("1e+", at("Exponent part is missing a number", 3, 1, 4)),
        ("-01", at("Unexpected number", 2, 1, 3)),
        ("\"é𝄞\" x", at(after, 6, 1, 7)),
        ("undefined", "\"undefined\" is not valid JSON".to_string()),
        (
            "[object Object]",
            "\"[object Object]\" is not valid JSON".to_string(),
        ),
        ("[1,]", token("]", "\"[1,]\"")),
        ("[fals]", token("]", "\"[fals]\"")),
        (
            "xxxxxxxxxxxxxxxxxxxx",
            token("x", "\"xxxxxxxxxxxxxxxxxxxx\""),
        ),
        (
            "xaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            token("x", "\"xaaaaaaaaa\"..."),
        ),
        (
            "{\"aaaaaaaaaaaaaaaaaaaaaaaa\": x}",
            token("x", "...\"aaaaaaa\": x}\""),
        ),
    ];
    for (input, message) in cases {
        assert_eq!(json_parse(input), Err(message), "{input:?}");
    }
}

#[test]
fn paths_resolve_as_node_posix_does() {
    for (path, normal, dir) in [
        ("", ".", "."),
        ("a/b/../c", "a/c", "a/b/.."),
        ("/a/../../b", "/b", "/a/../.."),
        ("../a/./b/", "../a/b/", "../a/."),
        ("./", "./", "."),
        ("a/../..", "..", "a/.."),
        ("foo/", "foo/", "."),
        ("//a", "/a", "//"),
        ("//", "/", "/"),
        ("///a//b", "/a/b", "///a/"),
    ] {
        assert_eq!(
            (path_normalize(path), path_dirname(path)),
            (normal.to_string(), dir.to_string()),
            "{path:?}"
        );
    }
    assert_eq!(path_join(&[]), ".");
    assert_eq!(path_join(&["a", "", "b/"]), "a/b/");
    assert_eq!(path_join(&["/a", "../..", "b"]), "/b");
    assert_eq!(path_resolve("/cwd/d", &["a", "/b", "..", "c"]), "/c");
    assert_eq!(path_resolve("/cwd/d", &["..", ""]), "/cwd");
    assert_eq!(path_resolve("/cwd/d", &["/x", "y/"]), "/x/y");
}

#[test]
fn file_errors_are_worded_as_node_words_them() {
    assert_eq!(
        node_fs_error(ErrorKind::NotFound, "open", "/x/nope").unwrap(),
        "ENOENT: no such file or directory, open '/x/nope'"
    );
    assert_eq!(
        node_fs_error(ErrorKind::NotADirectory, "stat", "/x/f/y").unwrap(),
        "ENOTDIR: not a directory, stat '/x/f/y'"
    );
    assert_eq!(
        node_fs_error(ErrorKind::PermissionDenied, "open", "/x/p").unwrap(),
        "EACCES: permission denied, open '/x/p'"
    );
    assert_eq!(
        node_fs_error(ErrorKind::IsADirectory, "read", "/x").unwrap(),
        "EISDIR: illegal operation on a directory, read"
    );
}

#[test]
fn js_json_formats_numbers_like_ecmascript() {
    for (value, expected) in [
        (0.000001_f64, "0.000001"),
        (1e-7_f64, "1e-7"),
        (1e20_f64, "100000000000000000000"),
        (1e21_f64, "1e+21"),
        (9_007_199_254_740_992.0_f64, "9007199254740992"),
        (-0.0_f64, "0"),
    ] {
        let num = serde_json::Number::from_f64(value).unwrap();
        assert_eq!(to_js_json_string(&num).unwrap(), expected, "{value:?}");
    }
}
