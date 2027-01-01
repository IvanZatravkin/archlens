//! Expected values were recorded from yaml 2.9.1 with `{ schema: 'core', maxAliasCount: 0 }`.

use super::{Node, Position, Value, parse, parse_document};
use crate::js;

fn render(node: &Node) -> String {
    match &node.value {
        Value::Null => "null".into(),
        Value::Bool(value) => value.to_string(),
        Value::Num(value) => format!("#{}", js::number_to_string(*value)),
        Value::Str(value) => format!("'{value}'"),
        Value::List(items) => {
            format!(
                "[{}]",
                items.iter().map(render).collect::<Vec<_>>().join(",")
            )
        }
        Value::Map(entries) => format!(
            "{{{}}}",
            entries
                .iter()
                .map(|(key, value)| format!("{key}:{}", render(value)))
                .collect::<Vec<_>>()
                .join(",")
        ),
    }
}

fn read(text: &str) -> String {
    render(&parse(text).expect("parses").expect("has contents"))
}

fn error(text: &str) -> String {
    parse(text).expect_err("refused")
}

#[test]
fn scalars_resolve_by_the_core_schema() {
    assert_eq!(
        read(
            "[0b11, +0x1F, 0x1F, 0o17, 1_000, yes, +12, -012, .5, 1., 1e3, -.Inf, +.NaN, '1', ~, NULL, True, tRue, !!int '7', !!int abc, !!str 5, ! 12]"
        ),
        "['0b11','+0x1F',#31,#15,'1_000','yes',#12,#-12,#0.5,#1,#1000,#-Infinity,'+.NaN','1',null,null,true,'tRue',#7,'abc','5','12']"
    );
}

#[test]
fn keys_keep_javascript_order_and_later_duplicates_of_another_type_win() {
    assert_eq!(
        read("b: 1\n2: x\n1: y\n\"01\": z\n\"2\": w\n<<: {a: 1}\n? \n: 3\n"),
        "{1:'y',2:'w',b:#1,01:'z',<<:{a:#1},:#3}"
    );
}

#[test]
fn equal_scalar_keys_of_one_type_are_refused() {
    assert_eq!(
        error("a: 1\na: 2\n"),
        "Map keys must be unique at line 2, column 1:\n\na: 1\na: 2\n^\n"
    );
    assert_eq!(
        error("x:\n  - {k: 1, k: 2}\n"),
        "Map keys must be unique at line 2, column 12:\n\n  - {k: 1, k: 2}\n           ^\n"
    );
    assert_eq!(
        error("0x1: a\n1: b\n"),
        "Map keys must be unique at line 2, column 1:\n\n0x1: a\n1: b\n^\n"
    );
}

#[test]
fn long_code_frames_are_trimmed() {
    let text = format!(
        "title: x\nlanes:\n  - id: a\n    label: {}\n    id: b\n",
        "y".repeat(100)
    );
    assert_eq!(
        error(&text),
        format!(
            "Map keys must be unique at line 5, column 5:\n\n    label: {}…\n    id: b\n    ^\n",
            "y".repeat(68)
        )
    );
}

#[test]
fn any_alias_is_refused_on_conversion_and_an_unused_anchor_is_not() {
    let text = "a: &x 1\nb: *x\n";
    assert_eq!(error(text), "Alias resolution is disabled");
    assert!(parse_document(text).errors.is_empty());
    assert_eq!(read("a: &x 1\n"), "{a:#1}");
}

#[test]
fn broken_documents_get_the_message_of_yaml() {
    // Rows of name, document and the message of yaml 2.9.1, or null where it accepts.
    let rows: serde_json::Value =
        serde_json::from_str(include_str!("syntax_errors.json")).expect("rows");
    let differ = [
        // Refused by both; yaml's reason needs more structure than libyaml hands over.
        "missing comma in flow map",
        "space then tab indent",
        "two anchors",
        "anchor on alias",
        // Accepted by yaml and refused here: libyaml loses the `]` after a `?` in a flow
        // sequence, and has no empty key without one.
        "question in flow",
        "key too long continuation",
    ];
    let mut wrong = Vec::new();
    for row in rows.as_array().expect("rows") {
        let name = row[0].as_str().expect("name");
        let found = parse(row[1].as_str().expect("text")).err();
        if found.as_deref() != row[2].as_str() && !differ.contains(&name) {
            wrong.push(serde_json::json!([name, found]));
        }
    }
    assert!(wrong.is_empty(), "messages differ: {wrong:#?}");
}

#[test]
fn quoted_and_flow_text_indented_too_little_is_refused_as_yaml_words_it() {
    for (text, expected) in [
        (
            "title: \"a\nb\"",
            "Missing closing \"quote at line 1, column 10",
        ),
        (
            "title: 'a\nb'",
            "Missing closing 'quote at line 1, column 10",
        ),
        (
            "pictures:\n  - title: \"long text\n    continues\"",
            "Missing closing \"quote at line 2, column 22",
        ),
        (
            "lanes: [\n{id: a}\n]",
            "Flow sequence in block collection must be sufficiently indented and end with a ] \
             at line 2, column 1",
        ),
        (
            "a:\n  b: {c: 1,\n  d: 2}",
            "Flow map in block collection must be sufficiently indented and end with a } \
             at line 3, column 3",
        ),
        (
            "a:\n  b: [[c\n  ]\n  ]",
            "Flow sequence in block collection must be sufficiently indented and end with a ] \
             at line 3, column 3",
        ),
        (
            "a: [\"b\n# c\"]",
            "Missing closing \"quote at line 1, column 7",
        ),
    ] {
        let found = error(text);
        assert!(found.starts_with(expected), "{text:?}: {found}");
    }
}

#[test]
fn quoted_and_flow_text_yaml_accepts_stays_accepted() {
    for text in [
        "title: \"a\n  b\"",
        "title: \"a\n\n  b\"",
        "lanes: [\n  {id: a}\n]",
        "a:\n  b: {\n    c: 1\n  }",
        "a: [\n# comment\n  b,\n\n  c\n ]",
        "- [a,\n  b]",
        "- [\n\t]",
        "a:\n- \"b\n c\"",
        "\"a\nb\"",
        "[\na,\nb\n]",
        "\u{feff}a: \"b\n c\"",
    ] {
        assert!(parse(text).is_ok(), "{text:?}: {:?}", parse(text));
    }
}

#[test]
fn a_comment_starting_the_line_after_a_value_in_braces_is_refused() {
    for text in [
        "{k: a # z\n# c\n}",
        "{k: a\n# c\n}",
        "- {k: [a] \n# c\n }",
        "- [k: 'a'\n# c\n ]",
    ] {
        let found = error(text);
        let expected = "Comments must be separated from other tokens by white space characters at line 2, column 1";
        assert!(found.starts_with(expected), "{text:?}: {found}");
    }
    for text in [
        "- [a\n# c\n ]",
        "{k: a,\n# c\n}",
        "{k: a\n\n# c\n}",
        "{k:\n# c\n}",
        "{k: a\n # c\n}",
    ] {
        assert!(parse(text).is_ok(), "{text:?}: {:?}", parse(text));
    }
}

#[test]
fn a_byte_order_mark_refuses_what_yaml_refuses() {
    for text in ["\u{feff}- a\n", "\u{feff}  a: 1\n  b: 2\n"] {
        assert!(parse(text).is_err(), "{text:?}");
    }
    for text in [
        "\u{feff}a: 1\nb: 2\n",
        "\u{feff}\n- a\n",
        "\u{feff}  a: 1\n",
        "\u{feff}[a]\n",
    ] {
        assert!(parse(text).is_ok(), "{text:?}: {:?}", parse(text));
    }
}

#[test]
fn the_tags_of_other_types_are_refused_however_written() {
    for (text, name) in [
        ("a: !!timestamp 2024", "timestamp"),
        ("a: !!set {b: null}", "set"),
        ("a: !<tag:yaml.org,2002:omap> [b: 1]", "omap"),
        (
            "%TAG !y! tag:yaml.org,2002:\n---\na: !y!pairs [b: 1]",
            "pairs",
        ),
        ("a: !!binary aGk=", "binary"),
        ("!!merge <<: {a: 1}", "merge"),
    ] {
        let found = error(text);
        let expected = format!("The tag !!{name} is not supported at line");
        assert!(found.starts_with(&expected), "{text:?}: {found}");
    }
}

#[test]
fn documents_and_tabs_have_exact_wording() {
    assert_eq!(
        error("a: 1\n---\nb: 2\n"),
        "Source contains multiple documents; please use YAML.parseAllDocuments() at line 2, column 1:\n\na: 1\n---\n^\n"
    );
    assert_eq!(
        error("a:\n\tb: 1\n"),
        "Tabs are not allowed as indentation at line 2, column 1:\n\na:\n\tb: 1\n^\n"
    );
}

#[test]
fn a_document_keeps_its_tree_beside_its_errors_and_positions() {
    let document = parse_document("a: 1\na: 2\nb: [😀, x]\n");
    assert_eq!(document.errors.len(), 1);
    let contents = document.contents.expect("has contents");
    assert_eq!(render(&contents), "{a:#2,b:['😀','x']}");
    let Value::Map(entries) = contents.value else {
        panic!("a mapping");
    };
    let Value::List(items) = &entries["b"].value else {
        panic!("a list");
    };
    assert_eq!(items[1].position, Position { line: 3, column: 9 });
}

#[test]
fn carets_and_columns_follow_the_authored_text() {
    for (text, expected) in [
        (
            "\u{feff}{a: 1, a: 2}",
            "Map keys must be unique at line 1, column 9:\n\n\u{feff}{a: 1, a: 2}\n        ^\n",
        ),
        (
            "a: 1\n&k a: 2",
            "Map keys must be unique at line 2, column 4:\n\n&k a: 2\n   ^\n",
        ),
        (
            "a:\n\t\tb: 1",
            "Tabs are not allowed as indentation at line 2, column 1:\n\na:\n\t\tb: 1\n^^\n",
        ),
        (
            "-\tb: 1",
            "Tabs are not allowed as indentation at line 1, column 2:\n\n-\tb: 1\n ^\n",
        ),
        (
            "a: 1\n---\n",
            "Source contains multiple documents; please use YAML.parseAllDocuments() at line 2, column 1:\n\na: 1\n---\n^^^\n",
        ),
    ] {
        assert_eq!(error(text), expected, "{text:?}");
    }
}

#[test]
fn a_block_scalar_at_the_end_of_a_file_without_a_newline_ends_with_one() {
    for (text, expected) in [
        ("steps: |\n  wash\n  dry", "{steps:'wash\ndry\n'}"),
        ("- >\n  wash\n  dry", "['wash dry\n']"),
        ("a: |+\n  wash", "{a:'wash\n'}"),
        ("a: |-\n  wash", "{a:'wash'}"),
        (
            "a: |\n  wash # not a comment",
            "{a:'wash # not a comment\n'}",
        ),
        ("a:\n  b: |\n    wash", "{a:{b:'wash\n'}}"),
        // White space alone on the last line: content only when indented into the block.
        ("a: |\n  wash\n    ", "{a:'wash\n  \n'}"),
        ("a: |+\n  wash\n  ", "{a:'wash\n'}"),
        ("k:\n  a: |+\n  ", "{k:{a:''}}"),
        ("a: wash\n  dry", "{a:'wash dry'}"),
    ] {
        assert_eq!(read(text), expected, "{text:?}");
    }
}

#[test]
fn only_newline_breaks_a_line() {
    for text in ["a: 1\rb: 2\r", "a: x\u{85}b: 2"] {
        assert!(parse(text).is_err(), "{text:?}");
    }
    assert_eq!(read("a: 1\r"), "{a:'1\r'}");
    assert_eq!(read("a: x\u{2028}y"), "{a:'x\u{2028}y'}");
    assert_eq!(read("0x20000000000001"), "#9007199254740992");
}

/// With no stand-in left, libyaml breaks lines where this module does not.
#[test]
fn an_error_past_the_last_newline_is_worded_without_a_panic() {
    let taken: String = ('\u{e000}'..='\u{f8ff}').collect();
    let text = format!("#{taken}\nx: 1\u{2028}z: 1\u{2028}y: 2: 3");
    assert!(parse(&text).is_err());
}

#[test]
fn hash_touching_colon_in_flow_mapping_is_refused() {
    for bad in [r#"{"foo":#bar}"#, "{'foo':#bar}"] {
        assert!(parse(bad).is_err(), "{bad}");
    }
    assert_eq!(read(r##"{"foo": "#bar"}"##), "{foo:'#bar'}");
    assert_eq!(read("{a:#bar}"), "{a:#bar:null}");
}

#[test]
fn before_m2_yaml_parser_discriminators() {
    let escaped = r#"&root !!map {&key !!str "a\u263A": &value !!str "b\n"}"#;
    assert_eq!(read(escaped), "{a☺:'b\n'}");

    assert_eq!(
        error("a: [1,, 2]\n"),
        "Unexpected , in flow sequence at line 1, column 7:\n\na: [1,, 2]\n      ^\n"
    );

    let hex = "0x100000000000000000000000000000000";
    let octal = format!("0o4{}", "0".repeat(42));
    assert_eq!(
        error(&format!("{hex}: a\n{octal}: b\n")),
        format!("Map keys must be unique at line 2, column 1:\n\n{hex}: a\n{octal}: b\n^\n")
    );

    for value in ['\u{1}', '\u{fffe}', '\u{ffff}'] {
        let foreign = format!("a: \"x{value}\u{e000}y\"");
        assert_eq!(read(&foreign), format!("{{a:'x{value}\u{e000}y'}}"));
    }

    let text = "{a: 1, b: 2,\u{2003}😀: 3, z: 4}";
    let Value::Map(entries) = parse(text).expect("parses").expect("map").value else {
        panic!("mapping");
    };
    assert_eq!(
        entries.keys().map(String::as_str).collect::<Vec<_>>(),
        vec!["a", "b", "\u{2003}😀", "z"]
    );
    assert_eq!(
        entries["b"].position,
        Position {
            line: 1,
            column: 11
        }
    );
    assert_eq!(
        entries["z"].position,
        Position {
            line: 1,
            column: 24
        }
    );
}
