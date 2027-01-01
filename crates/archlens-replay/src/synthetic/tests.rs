use super::{SignatureArity, normalize_type_def_for_comparison, parse_signature_arity};

#[test]
fn parse_signature_arity_covers_ts_rust_and_overloads() {
    assert_eq!(
        parse_signature_arity("() => void"),
        Some(SignatureArity {
            min: 0,
            max: Some(0)
        })
    );
    assert_eq!(
        parse_signature_arity("export function foo(a: string, b?: number): void"),
        Some(SignatureArity {
            min: 1,
            max: Some(2)
        })
    );
    assert_eq!(
        parse_signature_arity("fn run(&mut self, a: u32, b: Option<i32>) -> bool"),
        Some(SignatureArity {
            min: 2,
            max: Some(2)
        })
    );
    assert_eq!(
        parse_signature_arity("function many(a: number, ...rest: string[]): void"),
        Some(SignatureArity { min: 1, max: None })
    );
    assert_eq!(
        parse_signature_arity("fn f(x: i32): void\nfn f(x: i32, y: i32, z: i32): void"),
        Some(SignatureArity {
            min: 1,
            max: Some(3)
        })
    );
}

#[test]
fn normalize_type_def_strips_wrappers_and_normalizes_delimiters() {
    assert_eq!(
        normalize_type_def_for_comparison("export interface Foo { a: string, b: number }"),
        "{a:string;b:number}"
    );
    assert_eq!(
        normalize_type_def_for_comparison("export type Foo = { a: string; b: number; };"),
        "{a:string;b:number}"
    );
}
