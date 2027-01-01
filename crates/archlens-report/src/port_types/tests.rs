use super::normalize::{
    elide_param_names, normalize_type_def_for_comparison, types_match_semantically,
};

#[test]
fn parameter_names_are_elided_from_signatures_only() {
    for (text, expected) in [
        ("(doc: A, f?: B) => R", "(A, B?) => R"),
        (
            "fn f(&mut self, mut a: A, b: fn(x: u8) -> u8) -> R",
            "fn f(&mut self, A, fn(u8) -> u8) -> R",
        ),
        (
            "fn main(@builtin(position) p: vec4<f32>)",
            "fn main(@builtin(position) vec4<f32>)",
        ),
        (
            "f({ a, b }: Opts, ...rest: T[]): void",
            "f(Opts, ...T[]): void",
        ),
        ("(a::B)", "(a::B)"),
        ("x: y", "x: y"),
        (" vec3<f32> ", " vec3<f32> "),
    ] {
        assert_eq!(elide_param_names(text), expected, "{text}");
    }
}

#[test]
fn declarations_normalize_to_their_bodies() {
    for (text, expected) in [
        (
            "export interface A { a: string, b?: (x: number) => Map<K, V>; }",
            "{a:string;b?:(x:number)=>Map<K,V>}",
        ),
        (
            "pub struct P<T> { x: f32, // c\n y: /* /* n */ */ u32, }",
            "{x:f32;y:u32}",
        ),
        ("type X = | A | B;;", "|A|B"),
        ("pub(crate) type R = Result<(), E>;", "Result<(),E>"),
        ("const s = r#\"a, b\"#", "const s = r#\"a,b\"#"),
    ] {
        assert_eq!(normalize_type_def_for_comparison(text), expected, "{text}");
    }
}

#[test]
fn types_match_only_when_typescript_says_so() {
    for (authored, derived, same) in [
        ("(a: A) => R", "A => R", true),
        (
            "{ a: string, b: number }",
            "export interface O { a: string; b: number; }",
            true,
        ),
        ("fn f(a: u8) -> u8", "pub fn f(value: u8) -> u8", true),
        (
            "interface Wrong { a: string }",
            "interface Right { a: string }",
            false,
        ),
        ("fn f(a: u8)", "fn g(a: u8)", false),
        ("fn f(&self)", "fn f(&mut self)", false),
        ("(a: A, b: B) => R", "(a: A) => R", false),
    ] {
        assert_eq!(
            types_match_semantically(authored, derived),
            same,
            "{authored} / {derived}"
        );
    }
}

/// Today's compiler writes `({ data, digest, }: T)` where Rust writes no comma, so a report may
/// quote either. The answers are TypeScript's.
#[test]
fn a_comma_closing_a_destructured_parameter_does_not_count() {
    let comma = r#"({ data, digest, }: Pick<A, "data" | "digest">) => void"#;
    let both_ways = |a: &str, b: &str| {
        [
            types_match_semantically(a, b),
            types_match_semantically(b, a),
        ]
    };
    for (other, same) in [
        (
            r#"({ data, digest }: Pick<A, "data" | "digest">) => void"#,
            true,
        ),
        // the names inside a parameter's pattern are not part of its type
        (
            r#"({ other, name }: Pick<A, "data" | "digest">) => void"#,
            true,
        ),
        (r#"({ data, digest }: Pick<A, "data">) => void"#, false),
    ] {
        assert_eq!(both_ways(comma, other), [same; 2], "{other}");
    }
    // inside a type body the names are kept
    let body = "{ f: ({ data, digest, }: P) => void }";
    let renamed = "{ f: ({ data, other }: P) => void }";
    assert_eq!(both_ways(body, renamed), [false; 2]);
}

/// A report quotes today's text, comma included; Rust derives the same text without it.
#[test]
fn a_comma_closing_a_destructured_array_does_not_count() {
    for (quoted, derived, same) in [
        (
            "Array<([a, b,]: [number, number]) => void>",
            "Array<([a, b]: [number, number]) => void>",
            true,
        ),
        (
            "(list: X) => (([g, h,]: [symbol, null]) => void)[]",
            "(list: X) => (([g, h]: [symbol, null]) => void)[]",
            true,
        ),
        // a tuple type's own comma is as significant as TypeScript finds it
        ("Array<[string, number,]>", "Array<[string, number]>", false),
        (
            "Array<(t: [string, number,]) => void>",
            "Array<(t: [string, number]) => void>",
            false,
        ),
        (
            "Array<([a, b,]: [number, number]) => void>",
            "Array<([a, b]: [number, string]) => void>",
            false,
        ),
    ] {
        assert_eq!(
            [
                types_match_semantically(quoted, derived),
                types_match_semantically(derived, quoted),
            ],
            [same; 2],
            "{quoted} / {derived}"
        );
    }
}

mod sources;
