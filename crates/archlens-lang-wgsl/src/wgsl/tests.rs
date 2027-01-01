use super::*;

#[test]
fn preserves_function_and_nested_call_byte_spans() {
    let source = "// 🧭 before declarations\n@compute @workgroup_size(1) fn main() { if true { helper(); } }\nfn helper() {}";
    let module = naga::front::wgsl::parse_str(source).unwrap();
    let (handle, helper) = module.functions.iter().next().unwrap();
    let span = module.functions.get_span(handle);
    assert_eq!(helper.name.as_deref(), Some("helper"));
    assert_eq!(&source[span.to_range().unwrap()], "fn helper() {}");

    let mut calls = Vec::new();
    calls_in_block(
        &module.entry_points[0].function.body,
        &module,
        source,
        &mut calls,
    );
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].callee.as_deref(), Some("helper"));
    assert_eq!(
        &source[calls[0].span.start as usize..calls[0].span.end as usize],
        "helper()"
    );
    assert_eq!(module.functions[handle].name.as_deref(), Some("helper"));
}

#[test]
fn serializes_bare_parse_error_and_utf8_byte_span() {
    let source = "// 🧭\nfn broken() -> u32 { return no_such_symbol; }";
    let output: serde_json::Value =
        serde_json::from_str(&super::parse_wgsl_source(source)).unwrap();
    let identifier = "no_such_symbol";
    let start = source.find(identifier).unwrap();

    assert_eq!(
        output["message"],
        "no definition in scope for identifier: `no_such_symbol`"
    );
    assert_eq!(
        output["error_spans"],
        serde_json::json!([{ "start": start, "end": start + identifier.len() }])
    );
}

#[test]
fn locates_entry_points_at_their_fn_keyword() {
    let source = "// fn main\n@compute @workgroup_size(1) /* fn */ fn main() {}\n";
    let output: serde_json::Value =
        serde_json::from_str(&super::parse_wgsl_source(source)).unwrap();
    let entry = output["functions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["stage"] == "compute")
        .unwrap();
    assert_eq!(entry["location_derived"], false);
    let start = source.rfind("fn main").unwrap();
    assert_eq!(
        entry["span"],
        serde_json::json!({ "start": start, "end": source.trim_end().len() })
    );
}

#[test]
fn reads_unicode_function_names_from_call_spans() {
    let source = "fn café() {}\nfn main() { café(); }";
    let module = naga::front::wgsl::parse_str(source).unwrap();
    let (_, main) = module
        .functions
        .iter()
        .find(|(_, function)| function.name.as_deref() == Some("main"))
        .unwrap();
    let mut calls = Vec::new();
    calls_in_block(&main.body, &module, source, &mut calls);
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].callee.as_deref(), Some("café"));
    assert_eq!(calls[0].target.as_deref(), Some("café"));
}

#[test]
fn canonical_ir_ignores_function_and_parameter_names_but_keeps_operations() {
    let canonical = |source: &str| {
        let output: serde_json::Value =
            serde_json::from_str(&super::parse_wgsl_source(source)).unwrap();
        output["functions"][0]["canonical_form"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let add = canonical("fn first(value: f32) -> f32 { return value + 2.0; }");
    let renamed = canonical("fn renamed(input: f32) -> f32 { return input + 2.0; }");
    let multiply = canonical("fn renamed(input: f32) -> f32 { return input * 2.0; }");
    assert_eq!(add, renamed);
    assert_ne!(add, multiply);
    assert_eq!(
        add,
        r#"{"kind":"naga-ir","version":"30.0.2","function":{"name":null,"arguments":[{"name":null,"ty":0,"binding":null}],"result":{"ty":0,"binding":null},"local_variables":[],"expressions":[{"FunctionArgument":0},{"Literal":{"F32":2.0}},{"Binary":{"op":"Add","left":0,"right":1}}],"named_expressions":{},"body":[{"Emit":{"start":2,"end":3}},{"Return":{"value":2}}],"diagnostic_filter_leaf":null}}"#
    );
}

#[test]
fn helper_equivalence_is_stable_across_module_order_and_tracks_reached_definitions() {
    fn form(source: &str, function_name: &str) -> String {
        let module = naga::front::wgsl::parse_str(source).unwrap();
        let (_, function) = module
            .functions
            .iter()
            .find(|(_, function)| function.name.as_deref() == Some(function_name))
            .unwrap();
        let mut budget = budget::HELPER_EQUIVALENCE_OUTPUT_BUDGET;
        equivalence::helper_form(&module, function, &mut budget).unwrap()
    }

    let cases = [
        (
            "function names and declaration order are incidental",
            "fn twice(x: f32) -> f32 { return x * 2.0; } fn root(x: f32) -> f32 { return twice(x); }",
            "fn entry(input: f32) -> f32 { return dup(input); } fn dup(value: f32) -> f32 { return value * 2.0; }",
            "root",
            "entry",
            true,
        ),
        (
            "a reached callee literal changes the form",
            "fn twice(x: f32) -> f32 { return x * 2.0; } fn root(x: f32) -> f32 { return twice(x); }",
            "fn twice(x: f32) -> f32 { return x * 3.0; } fn root(x: f32) -> f32 { return twice(x); }",
            "root",
            "root",
            false,
        ),
        (
            "a reached constant initializer changes the form",
            "const SCALE: f32 = 2.0; fn root(x: f32) -> f32 { return x * SCALE; }",
            "const SCALE: f32 = 3.0; fn root(x: f32) -> f32 { return x * SCALE; }",
            "root",
            "root",
            false,
        ),
        (
            "unbound globals retain their legacy name identity",
            "var<private> secret: f32; fn root() -> f32 { return secret; }",
            "var<private> hidden: f32; fn root() -> f32 { return hidden; }",
            "root",
            "root",
            false,
        ),
        (
            "unbound global storage space remains semantically distinct",
            "var<private> state: f32; fn root() -> f32 { return state; }",
            "var<workgroup> state: f32; fn root() -> f32 { return state; }",
            "root",
            "root",
            false,
        ),
        (
            "override names retain their legacy identity",
            "override SCALE: f32 = 2.0; fn root(x: f32) -> f32 { return x * SCALE; }",
            "override FACTOR: f32 = 2.0; fn root(x: f32) -> f32 { return x * FACTOR; }",
            "root",
            "root",
            false,
        ),
        (
            "bound globals use binding identity instead of source names",
            "@group(0) @binding(1) var first: texture_2d<f32>; fn root() { let value = textureLoad(first, vec2<i32>(0, 0), 0); }",
            "@group(0) @binding(1) var second: texture_2d<f32>; fn root() { let value = textureLoad(second, vec2<i32>(0, 0), 0); }",
            "root",
            "root",
            true,
        ),
        (
            "empty emits from implicit and explicit splats do not affect the form",
            "fn root(x: vec2<f32>) -> f32 { var y = x * 0.7 + 0.2; y *= 3.0; return y.x - y.y; }",
            "fn root(x: vec2<f32>) -> f32 { var y = x * 0.7 + vec2f(0.2); y = y * 3.0; return y.x - y.y; }",
            "root",
            "root",
            true,
        ),
        (
            "type and member spellings do not affect structure",
            "struct Point { x: f32, } fn root(p: Point) -> f32 { return p.x; }",
            "struct Unused { index: u32, } struct Coord { value: f32, } fn root(p: Coord) -> f32 { return p.value; }",
            "root",
            "root",
            true,
        ),
    ];

    for (label, left, right, left_name, right_name, equal) in cases {
        assert_eq!(
            form(left, left_name) == form(right, right_name),
            equal,
            "{label}"
        );
    }

    let output: serde_json::Value = serde_json::from_str(&super::parse_wgsl_source(
        "fn root(x: f32) -> f32 { return x; }",
    ))
    .unwrap();
    assert_eq!(
        output["helper_equivalence_version"],
        equivalence::VERSION.as_str()
    );
    assert_eq!(
        output["functions"][0]["helper_equivalence_version"],
        equivalence::VERSION.as_str()
    );
    assert!(output["functions"][0]["helper_equivalence_form"].is_string());
    assert!(
        output["functions"][0]
            .get("helper_equivalence_error")
            .is_none()
    );
}

#[test]
fn helper_equivalence_output_respects_the_shared_budget() {
    let source = "fn root(value: f32) -> f32 { return value + 1.0; }";
    let output: serde_json::Value =
        serde_json::from_str(&parse_with_helper_budget(source, 0)).unwrap();
    let fact = &output["functions"][0];
    assert_eq!(
        fact["helper_equivalence_version"],
        equivalence::VERSION.as_str()
    );
    assert!(fact.get("helper_equivalence_form").is_none());
    assert!(
        fact["helper_equivalence_error"]
            .as_str()
            .unwrap()
            .contains("output budget")
    );
    assert!(fact["canonical_form"].is_string());
}
