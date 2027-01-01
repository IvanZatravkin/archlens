use super::*;

#[test]
fn rust_string_constants_read_as_in_typescript() {
    let source = r####"
// const PRELUDE: &str = "commented out";
/* nested /* comment */ pub const PRELUDE: &str = r#"also commented"#; */
const OTHER: &str = "const PRELUDE: &str = \"inside string\";";
pub(crate) const PRELUDE: &'static str = r##"a "quote" and #hash"##;
const ESCAPED: &str = "a\nb\tc\r\n\"q\'s\\z\0\x41\u{03A9}";
const MACRO_RHS: &str = concat!("a", "b");
const DUP: &str = "one";
const DUP: &str = "two";
"####;
    let read = |name| extract_rust_string_const(source, name);
    assert_eq!(read("PRELUDE").as_deref(), Ok(r##"a "quote" and #hash"##));
    assert_eq!(
        read("ESCAPED").as_deref(),
        Ok("a\nb\tc\r\n\"q's\\z\0A\u{3a9}")
    );
    assert_eq!(
        read("MACRO_RHS"),
        Err("Rust const MACRO_RHS must be a plain or raw string literal".to_owned())
    );
    assert_eq!(
        read("DUP"),
        Err("Rust string const DUP has 2 definitions; expected 1".to_owned())
    );
    assert_eq!(
        read("MISSING"),
        Err("Rust string const MISSING not found".to_owned())
    );
}

#[test]
fn naga_positions_of_composed_text_map_back_to_their_source() {
    let preamble = Preamble {
        text: String::new(),
        lines: 2,
        segments: vec![PreambleSegment {
            desc: "a.rs::P".to_owned(),
            start_line: 1,
            end_line: 2,
        }],
    };
    assert_eq!(
        remap_naga_error("wgsl:5:12 and wgsl:2:3 xwgsl:9:9", &preamble),
        "wgsl:3:12 and (preamble a.rs::P:2:3) xwgsl:9:9"
    );
}

#[test]
fn an_empty_brace_choice_still_picks_the_composition() {
    let preamble = "fn shade() -> f32 { return 1.0; }\n";
    let source = "@fragment fn fs() -> @location(0) vec4f { return vec4f(shade()); }\n";
    let files = [("common.wgsl", preamble), ("flow.wgsl", source)];
    let snapshot = EngineSnapshot {
        label: "head".to_owned(),
        revision: None,
        files: (files.iter())
            .map(|&(path, text)| (path.to_owned(), text.to_owned()))
            .collect(),
        links: Default::default(),
        directories: Vec::new(),
        uncaptured: Vec::new(),
        inventory: Vec::new(),
        fingerprint: String::new(),
    };
    let rule = serde_json::from_value(serde_json::json!({
        "shaders": ["flow{,_fog}.wgsl"], "preamble": ["common.wgsl"]
    }))
    .unwrap();
    let parsed = parse_shader(&snapshot, &[Composition::new(rule)], "flow.wgsl", source);
    assert!(matches!(parsed, ParsedShader::Ir(NagaIr::Ok(_))));
}

/// Guards `rustConst` + file preambles in order, shifting function/entry-point spans back to
/// the shader's own lines, missing preamble errors, and errors inside a preamble.
#[test]
fn preambles_shift_spans_and_report_missing_or_broken_preambles() {
    let snap = |files: &[(&str, &str)]| EngineSnapshot {
        label: "head".to_owned(),
        revision: None,
        files: files
            .iter()
            .map(|&(p, t)| (p.to_owned(), t.to_owned()))
            .collect(),
        links: Default::default(),
        directories: Vec::new(),
        uncaptured: Vec::new(),
        inventory: Vec::new(),
        fingerprint: String::new(),
    };
    let rule = |preamble: serde_json::Value| {
        let r = serde_json::from_value(serde_json::json!({
            "shaders": ["ok.wgsl"], "preamble": preamble
        }))
        .unwrap();
        vec![Composition::new(r)]
    };
    let shader = "fn own() -> f32 { return X; }\n@fragment fn fs() -> @location(0) vec4f {\n  return vec4f(helper() + own());\n}\n";
    let files = snap(&[
        (
            "a.rs",
            "pub const PRELUDE: &str = \"fn helper() -> f32 { return 1.0; }\\n\";\n",
        ),
        ("b.wgsl", "const X: f32 = 2.0;\n"),
        ("bad.wgsl", "fn broken( {\n"),
        ("ok.wgsl", shader),
    ]);

    let ok = parse_shader(
        &files,
        &rule(serde_json::json!([{ "file": "a.rs", "rustConst": "PRELUDE" }, "b.wgsl"])),
        "ok.wgsl",
        shader,
    );
    let module = match ok {
        ParsedShader::Ir(NagaIr::Ok(module)) => module,
        ParsedShader::Ir(NagaIr::Err(failure)) => {
            panic!("expected composed IR, got parse error: {}", failure.error)
        }
        ParsedShader::Uncomposable(msg) => {
            panic!("expected composed IR, got uncomposable: {msg}")
        }
    };
    assert_eq!(module.entry_points.len(), 1);
    // Naga drops entry-point spans, so `remap_module` uses `local_function_spans` (`fn fs`).
    assert_eq!(module.entry_points[0].span.start, 40);
    // Non-entry functions retain Naga spans, so `remap` must shift `own` back past the preamble.
    let own = module
        .functions
        .iter()
        .find(|f| f.name == "own")
        .expect("shader helper own");
    assert_eq!(own.span.start, 0);
    assert!(
        module.functions.iter().all(|f| f.name != "helper"),
        "preamble function leaked into shader functions: {:?}",
        module.functions
    );

    let err = parse_shader(
        &files,
        &rule(serde_json::json!(["bad.wgsl"])),
        "ok.wgsl",
        shader,
    );
    let failure = match err {
        ParsedShader::Ir(NagaIr::Err(failure)) => failure,
        ParsedShader::Ir(NagaIr::Ok(_)) => {
            panic!("expected preamble parse error, got composed IR")
        }
        ParsedShader::Uncomposable(msg) => {
            panic!("expected preamble parse error, got uncomposable: {msg}")
        }
    };
    assert!(
        failure.error.contains("(preamble bad.wgsl:1:12)"),
        "{}",
        failure.error
    );

    let miss = parse_shader(
        &files,
        &rule(serde_json::json!(["missing.wgsl"])),
        "ok.wgsl",
        shader,
    );
    match miss {
        ParsedShader::Uncomposable(msg) => assert_eq!(
            msg,
            "WGSL preamble missing.wgsl unavailable in captured snapshot"
        ),
        ParsedShader::Ir(_) => panic!("expected uncomposable missing preamble, got IR"),
    }
}
