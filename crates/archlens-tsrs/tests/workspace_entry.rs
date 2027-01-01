use std::collections::BTreeMap;

use archlens_tsrs::open_from_files;

/// Imports that one of our lookups resolves to a path with a TypeScript extension which the import
/// itself does not end in. The checker must not read an extension from them.
#[test]
fn a_member_import_resolved_by_our_lookup_does_not_crash_the_checker() {
    // (import, lib's package.json, lib's file)
    let cases = [
        ("lib", r#"{"name":"lib","main":"index.ts"}"#, "index.ts"),
        // `*` covers only part of the extension
        (
            "lib/ts",
            r#"{"name":"lib","exports":{"./*":"./index.*"}}"#,
            "index.ts",
        ),
        (
            "lib/x.d.ts/",
            r#"{"name":"lib","exports":{"./*":"./src/*"}}"#,
            "src/x.d.ts",
        ),
    ];
    for (import, manifest, target) in cases {
        let files = BTreeMap::from([
            (
                "package.json".to_owned(),
                r#"{"workspaces":["packages/*"]}"#.to_owned(),
            ),
            (
                "packages/app/a.ts".to_owned(),
                format!("export * from '{import}';\n"),
            ),
            ("packages/lib/package.json".to_owned(), manifest.to_owned()),
            (
                format!("packages/lib/{target}"),
                "export declare const h: number;\n".to_owned(),
            ),
        ]);
        let program = open_from_files(files, None).unwrap();
        let names = program.with_session(|session| {
            let file = session.file_for_path("packages/app/a.ts").unwrap();
            let module = session.symbols().module_symbol(file).unwrap();
            let exports = session.symbols().exports_of_module(module);
            exports
                .into_iter()
                .map(|symbol| session.read().symbol_info(symbol).name)
                .collect::<Vec<_>>()
        });
        assert_eq!(names, ["h"], "{import}");
    }
}
