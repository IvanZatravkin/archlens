use super::*;

#[test]
fn refuses_executable_config_and_parses_yaml_json() {
    assert!(parse_data_only_config("module.exports = {}", Some("cfg.js")).is_err());
    assert!(parse_data_only_config("export default {}", Some("cfg.ts")).is_err());
    let cfg =
        parse_data_only_config("project: tsconfig.json\nmaxFiles: 100\n", Some("a.yaml")).unwrap();
    assert_eq!(cfg.project.as_deref(), Some("tsconfig.json"));
    assert_eq!(cfg.max_files, Some(100));
    assert!(parse_data_only_config(r#"{"unknownKey": 1}"#, None).is_err());
}

/// Expected messages are what `dist` of `src/core/config.ts` throws for the same texts.
#[test]
fn refusals_are_worded_and_ordered_as_typescript_does() {
    let channel = |send: &str| {
        format!(
            r#"{{"channels":[{{"id":"a","send":{send},"receive":{{"scope":["y"],"call":"on","keyArg":1}}}}]}}"#
        )
    };
    let cases = [
        (
            r#"{"maxTotalBytes":0,"maxFiles":0}"#.to_string(),
            "maxFiles must be a positive integer",
        ),
        (
            r#"{"project":"C:/x"}"#.to_string(),
            r#"Unsafe repository path: "C:/x""#,
        ),
        (
            r#"{"execution":null}"#.to_string(),
            "execution must be an object",
        ),
        (
            r#"{"execution":{"entries":[{"file":"a.ts"}]}}"#.to_string(),
            "Unsupported execution entry kind undefined; use one of browser-main, node-main, dedicated-worker, shared-worker, node-worker, unknown",
        ),
        (
            r#"{"diagrams":{"workerCopies":[{"directory":"d","sourceRoot":" ","separator":"_"}]}}"#
                .to_string(),
            "workerCopies.sourceRoot must be a repository-relative directory",
        ),
        (
            r#"{"frame":{"callShapes":[{"pattern":"x"}]}}"#.to_string(),
            "frame.callShapes[0] must specify mode or direction",
        ),
        (
            r#"{"wgsl":{"compose":[{"shaders":["s"],"preamble":[{"file":"a//b.wgsl"}]}]}}"#
                .to_string(),
            r#"wgsl.compose[0].preamble[0].file must be a normalized repository-relative path: "a//b.wgsl""#,
        ),
        (
            r#"{"channels":[1]}"#.to_string(),
            "channels[0] must be a JSON object",
        ),
        (
            channel(r#"{"scope":[],"call":"post","keyArg":0}"#),
            "channels[0].send.scope must contain at least one nonempty string",
        ),
        (
            r#"{"a":1,}"#.to_string(),
            "Expected double-quoted property name in JSON at position 7 (line 1 column 8)",
        ),
    ];
    for (text, message) in cases {
        let error = parse_data_only_config(&text, None).expect_err(&text);
        assert_eq!(error.to_string(), message, "{text}");
    }
    let accepted = parse_data_only_config(r#"{"maxFiles":2.0}"#, None).unwrap();
    assert_eq!(accepted.max_files, Some(2));
}

#[test]
fn a_refused_call_shape_pattern_is_named_with_the_reason() {
    for (pattern, reason) in [
        ("a(", "Unbalanced parenthesis"),
        ("(?i:a)", "inline flags such as (?i:…) are not supported"),
        ("(?<𝒜>a)", "Invalid token at named capture group identifier"),
    ] {
        let config = serde_json::json!({ "frame": { "callShapes": [
            { "mode": "sample", "pattern": pattern, "match": "regex" }
        ] } });
        let error = validate_config_value(&config).unwrap_err();
        let message = format!("frame.callShapes[0].pattern /{pattern}/ cannot be used: {reason}");
        assert_eq!(error.to_string(), message);
    }
}

#[test]
fn a_shader_pattern_that_cannot_be_matched_exactly_is_refused() {
    let config = serde_json::json!({ "wgsl": { "compose": [
        { "shaders": ["a.wgsl", format!("!{}", "a".repeat(4097))], "preamble": ["c.wgsl"] }
    ] } });
    let message = format!(
        "wgsl.compose[0].shaders pattern \"!{}\" cannot be used: it is longer than 4096 bytes",
        "a".repeat(4097)
    );
    let error = validate_config_value(&config).unwrap_err();
    assert_eq!(error.to_string(), message);
}

/// Expected values from `parseDataOnlyConfig` on the same texts.
#[test]
fn yaml_configs_are_read_as_typescript_reads_them() {
    let read = |text| parse_data_only_config(text, Some("c.yaml"));
    let error = |text| read(text).unwrap_err().to_string();
    assert_eq!(
        error("include: &a [\"a\"]\nexclude: *a\n"),
        "Alias resolution is disabled"
    );
    assert_eq!(
        error("include: [a\nmaxFiles: 1\n"),
        "Flow sequence in block collection must be sufficiently indented and end with a ] \
         at line 2, column 1:\n\ninclude: [a\nmaxFiles: 1\n^\n"
    );
    // the core schema reads `010` as ten and `yes` as text; keys keep the file's order
    let config = read("include: [a]\nproject: yes\nmaxFiles: 010\n").unwrap();
    assert_eq!(
        config.written().to_string(),
        r#"{"include":["a"],"project":"yes","maxFiles":10}"#
    );
}
