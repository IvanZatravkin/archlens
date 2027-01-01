use std::collections::BTreeMap;

use archlens_tsrs::open_from_files;

/// Expected names from TypeScript's analysis of the same files: by the file of the first
/// declaration in program order (`b.ts` is loaded before the `a.ts` that imports it), then its
/// position, not functions first.
#[test]
fn a_module_lists_its_exports_in_declaration_order() {
    let files = BTreeMap::from([
        (
            "a.ts".to_string(),
            "export type Kind = string;\nexport const list = [1];\n\
             export function url() { return 1; }\nexport * from './b';\n"
                .to_string(),
        ),
        (
            "b.ts".to_string(),
            "export const later = 1;\nexport function first() {}\n".to_string(),
        ),
    ]);
    let program = open_from_files(files, None).unwrap();
    let names = program.with_session(|session| {
        let file = session.file_for_path("a.ts").unwrap();
        let module = session.symbols().module_symbol(file).unwrap();
        let exports = session.symbols().exports_of_module(module);
        exports
            .into_iter()
            .map(|symbol| session.read().symbol_info(symbol).name)
            .collect::<Vec<_>>()
    });
    assert_eq!(names, ["later", "first", "Kind", "list", "url"]);
}
