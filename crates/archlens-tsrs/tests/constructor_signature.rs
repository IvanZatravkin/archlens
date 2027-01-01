use std::collections::BTreeMap;

use archlens_tsrs::open_from_files;
use archlens_types::SyntaxKind;

/// The signature of every constructor in one file, in source order.
fn constructor_signatures(source: &str) -> Vec<String> {
    let files = BTreeMap::from([("a.ts".to_string(), source.to_string())]);
    let program = open_from_files(files, None).unwrap();
    program.with_session(|session| {
        let file = session.file_for_path("a.ts").unwrap();
        session
            .ast()
            .collect_preorder(file)
            .into_iter()
            .filter(|&node| session.read().node_kind(node) == SyntaxKind::Constructor)
            .collect::<Vec<_>>()
            .into_iter()
            .map(|node| session.types().format_signature(node).unwrap())
            .collect()
    })
}

/// Expected texts from TypeScript's analysis of the same file: a constructor's signature has no
/// `new` of its own, and a parameter's constructor type keeps it.
#[test]
fn only_the_signature_itself_loses_new() {
    let source = "export class Box { constructor(make: new () => string) {} }\n\
         export abstract class Base<T> { protected constructor(x: T, make: abstract new () => T) {} }\n";
    assert_eq!(
        constructor_signatures(source),
        [
            "(make: new () => string) => Box",
            "<T>(x: T, make: abstract new () => T) => Base<T>",
        ]
    );
}

/// Expected texts from TypeScript 7.1.2: a signature that names an anonymous class cannot be
/// written as a declaration and keeps `new`. An unnamed default export has a name, `default`.
#[test]
fn a_signature_naming_an_anonymous_class_keeps_new() {
    let source = "export function unique() {
    return class {
        constructor(x: number) {}
    };
}
export function makeError() {
    return class extends Error {
        constructor(message: string, code?: string) {
            super(message + code);
        }
    };
}
export class Holds {
    constructor(value: InstanceType<ReturnType<typeof unique>>) {}
}
export class Infers {
    constructor(value = new (unique())(1)) {}
}
export default abstract class {
    constructor(a: string) {}
}
";
    assert_eq!(
        constructor_signatures(source),
        [
            "new (x: number) => (Anonymous class)",
            "new (message: string, code?: string) => (Anonymous class)",
            "(value: InstanceType<ReturnType<typeof unique>>) => Holds",
            "new (value?: (Anonymous class)) => Infers",
            "(a: string) => default",
        ]
    );
}
