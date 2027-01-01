use super::*;
use archlens_types::{NodeId, SignatureKind, SyntaxKind, TypeId, TypeMembers};

fn find_decl(s: &mut TsSession<'_>, stmts: &[NodeId], name: &str) -> NodeId {
    stmts
        .iter()
        .copied()
        .find(|&n| {
            s.ast()
                .node_declaration_name(n)
                .and_then(|dn| s.read().node_literal_text(dn))
                .as_deref()
                == Some(name)
        })
        .unwrap()
}

fn assert_member_queries(s: &mut TsSession<'_>, sub_ty: TypeId, indexed_ty: TypeId) -> TypeMembers {
    // 2. type_group + type_members + signature_parts
    let sub_group = s.types().type_group(sub_ty);
    assert!(sub_group.is_object);
    assert!(!sub_group.is_any);
    let sub_members = s.types().type_members(sub_ty);
    assert!(
        !sub_members.bases.is_empty(),
        "SubPayload extends SuperPayload"
    );
    assert!(!sub_members.properties.is_empty());

    let idx_members = s.types().type_members(indexed_ty);
    assert!(idx_members.string_index.is_some());
    assert!(idx_members.number_index.is_some());
    assert!(!idx_members.call_signatures.is_empty());
    assert!(!idx_members.construct_signatures.is_empty());
    let call_parts = s.types().signature_parts(idx_members.call_signatures[0]);
    assert_eq!(call_parts.parameters.len(), 1);
    assert!(!s.types().type_group(call_parts.return_type).is_any);
    sub_members
}

fn assert_signature_alternatives(s: &mut TsSession<'_>, reexp_nodes: &[NodeId]) {
    let call_nodes: Vec<NodeId> = reexp_nodes
        .iter()
        .copied()
        .filter(|&n| s.read().node_kind(n) == SyntaxKind::CallExpression)
        .collect();
    let mut found_union_alt = false;
    let mut found_elem_alt = false;
    for cn in call_nodes {
        let expr = s.ast().node_expression(cn).unwrap();
        let ty = s.types().type_at_location(expr);
        if !s.read().type_is_union(ty)
            && s.read().node_kind(expr) != SyntaxKind::ElementAccessExpression
        {
            continue;
        }
        let (alts, _) = s.symbols().signature_alternatives(ty, SignatureKind::Call);
        if s.read().node_kind(expr) == SyntaxKind::Identifier && !alts.is_empty() {
            found_union_alt = true;
        }
        if s.read().node_kind(expr) == SyntaxKind::ElementAccessExpression && !alts.is_empty() {
            found_elem_alt = true;
        }
    }
    assert!(found_union_alt, "union call signature_alternatives");
    assert!(found_elem_alt, "element-access signature_alternatives");
}

#[test]
fn positive_coverage_all_12_queries_and_directional_assignability() {
    // Combines arch-engine ts7-session.test.ts:83-99 + ArchLens report-ts-assignability.test.cjs cases.
    let files = map(&[
        (
            "tsconfig.json",
            r#"{"compilerOptions":{"strict":true,"target":"ES2022","module":"ESNext"}}"#,
        ),
        (
            "src/types.ts",
            r#"
export interface SuperPayload { id: string; }
export interface SubPayload extends SuperPayload { extra: number; }
export type UntypedPayload = any;
export interface BaseBox { value: string; }
export interface Indexed { [k: string]: number; [i: number]: number; (x: number): string; new (x: number): BaseBox; }
export type UnionFn = ((a: number) => string) | ((a: number) => number);
export async function loadBox(): Promise<SubPayload> { return { id: "a", extra: 1 }; }
export const handlers = { a: (x: number) => x + 1, b: (x: number) => x - 1 };
export const broken: number = "not-a-number";
"#,
        ),
        (
            "src/reexport.ts",
            r#"
import { loadBox, SubPayload as LocalSub, handlers } from "./types";
export { LocalSub as RenamedSub };
export function callSites(fn: import("./types").UnionFn, key: "a" | "b") {
    const p = loadBox();
    const u = fn(1);
    const h = handlers[key](2);
    return { p, u, h };
}
"#,
        ),
    ]);

    let program = open_from_files(files, Some("tsconfig.json".to_string())).unwrap();
    assert!(!program.configured_files().is_empty());

    program.with_session(|s| {
        let types_file = s.file_for_path("src/types.ts").unwrap();
        let reexp_file = s.file_for_path("src/reexport.ts").unwrap();

        // 1. Directional assignability: SubPayload -> SuperPayload true, reverse false, any flagged.
        let stmts = s.ast().file_statements(types_file);
        let super_decl = find_decl(s, &stmts, "SuperPayload");
        let sub_decl = find_decl(s, &stmts, "SubPayload");
        let any_decl = find_decl(s, &stmts, "UntypedPayload");
        let indexed_decl = find_decl(s, &stmts, "Indexed");
        let load_decl = find_decl(s, &stmts, "loadBox");

        let super_ty = s.types().type_at_location(super_decl);
        let sub_ty = s.types().type_at_location(sub_decl);
        let any_ty = s.types().type_at_location(any_decl);
        let indexed_ty = s.types().type_at_location(indexed_decl);

        assert!(s.types().is_type_assignable_to(sub_ty, super_ty));
        assert!(!s.types().is_type_assignable_to(super_ty, sub_ty));
        assert!(s.types().type_group(any_ty).is_any);

        let sub_members = assert_member_queries(s, sub_ty, indexed_ty);

        // 3. awaited_type + format_signature
        let load_sig = s.symbols().declaration_signature(load_decl).unwrap();
        let load_ret = s.types().signature_parts(load_sig).return_type;
        let awaited = s
            .types()
            .awaited_type(load_ret)
            .expect("Promise<SubPayload> awaits");
        assert!(s.types().is_type_assignable_to(awaited, super_ty));
        let fmt_sig = s.types().format_signature(load_decl).unwrap();
        assert!(fmt_sig.contains("Promise<SubPayload>"), "got {fmt_sig}");

        // 4. export_local_target + roots + symbol_declarations + type_of_symbol_at_location
        let reexp_nodes = s.ast().collect_preorder(reexp_file);
        let export_spec = reexp_nodes
            .iter()
            .copied()
            .find(|&n| s.read().node_kind(n) == SyntaxKind::ExportSpecifier)
            .unwrap();
        let local_target = s
            .symbols()
            .export_local_target(export_spec)
            .expect("local target");
        assert_eq!(s.read().symbol_info(local_target).name, "LocalSub");
        let aliased = s.symbols().resolve_alias(local_target).unwrap();
        let roots = s.symbols().root_symbols(aliased);
        assert!(!roots.is_empty());
        let decls = s.symbols().symbol_declarations(aliased);
        assert!(decls.iter().all(|d| d.is_some()) && !decls.is_empty());

        let prop_sym = sub_members.properties[0];
        let prop_decl = s.symbols().symbol_declarations(prop_sym)[0].unwrap();
        let prop_ty = s.types().type_of_symbol_at_location(prop_sym, prop_decl);
        assert!(!s.types().type_group(prop_ty).is_any);

        assert_signature_alternatives(s, &reexp_nodes);

        // 6. semantic diagnostics (TS2322 on broken: number = "not-a-number")
        let sem_diags = s.semantic_diagnostics(types_file);
        assert!(
            sem_diags.iter().any(|d| d.code == 2322),
            "expected TS2322 in {sem_diags:?}"
        );
    });
}

#[test]
fn semantic_fingerprint_handles_regexes_and_nested_templates() {
    let fp = |source: &str| {
        let prog = open_from_files(map(&[("a.ts", source)]), None).unwrap();
        prog.with_session(|s| {
            let file = s.file_for_path("a.ts").unwrap();
            let root = s.ast().file_root_node(file);
            s.node_semantic_fingerprint(root)
        })
    };
    // A quote inside a regex literal must not swallow the following call arguments.
    assert_ne!(
        fp(r#"const q = /"/; load("http://a.example", 1);"#),
        fp(r#"const q = /"/; load("http://b.example", 2);"#),
    );
    // Formatting around and inside a regex literal and nested template must not change the hash.
    assert_eq!(
        fp(r#"const r = /([^\s=<>/]+)(?:"([^"]*)"|'([^']*)')/; const s = `${`${a + 1}`}`;"#),
        fp("const r=/([^\\s=<>/]+)(?:\"([^\"]*)\"|'([^']*)')/;const s=`${`${\n  a+1\n}`}`;"),
    );
}

#[test]
fn semantic_fingerprint_reads_jsx_attribute_strings_from_ast() {
    let fp_tsx = |source: &str| {
        let prog = open_from_files(map(&[("a.tsx", source)]), None).unwrap();
        prog.with_session(|s| {
            let file = s.file_for_path("a.tsx").unwrap();
            let root = s.ast().file_root_node(file);
            s.node_semantic_fingerprint(root)
        })
    };
    // Real newline inside a JSX string attribute must not hide text after it as a comment.
    assert_ne!(
        fp_tsx("export const a = <p t=\"see\n http://a.example\"/>;"),
        fp_tsx("export const a = <p t=\"see\n http://b.example\"/>;"),
    );
    // Backslash-quote is literal in JSX attributes and must not swallow the next attribute.
    assert_ne!(
        fp_tsx(r#"export const a = <p t="C:\" h="//a.example"/>;"#),
        fp_tsx(r#"export const a = <p t="C:\" h="//b.example"/>;"#),
    );
    // Formatting around those attributes stays formatting-only.
    assert_eq!(
        fp_tsx("export const a = <p t=\"see\n http://a.example\"/>;"),
        fp_tsx("export const a = <p   t = \"see\n http://a.example\"  />;"),
    );
    assert_eq!(
        fp_tsx(r#"export const a = <p t="C:\" h="//a.example"/>;"#),
        fp_tsx(r#"export const a = <p   t = "C:\"   h = "//a.example"  />;"#),
    );
}

#[test]
fn semantic_fingerprint_hashes_real_text_for_jsdoc_types() {
    const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    let fp_of = |source: &str, want: SyntaxKind| {
        let files = map(&[
            (
                "a.d.ts",
                "export interface Alpha { x: number; }\nexport interface Beta { x: string; }\n",
            ),
            ("a.js", source),
        ]);
        let prog = open_from_files(files, None).unwrap();
        prog.with_session(|s| {
            let file = s.file_for_path("a.js").unwrap();
            let node = s
                .ast()
                .collect_preorder(file)
                .into_iter()
                .find(|&n| s.read().node_kind(n) == want)
                .unwrap_or_else(|| panic!("missing {want:?} in {source}"));
            s.node_semantic_fingerprint(node)
        })
    };

    // `@typedef` -> JSTypeAliasDeclaration
    let td_a = fp_of(
        "/**\n * @typedef {{ a: number }} Foo\n */\nexport const v = 1;\n",
        SyntaxKind::JSTypeAliasDeclaration,
    );
    let td_a_fmt = fp_of(
        "/**\n *   @typedef {{\n *     a:   number\n *   }} Foo\n */\nexport const v = 1;\n",
        SyntaxKind::JSTypeAliasDeclaration,
    );
    let td_b = fp_of(
        "/**\n * @typedef {{ a: string }} Foo\n */\nexport const v = 1;\n",
        SyntaxKind::JSTypeAliasDeclaration,
    );
    assert_ne!(td_a, EMPTY_SHA256, "@typedef must not hash empty bytes");
    assert_ne!(td_a, td_b, "@typedef edit must change fingerprint");
    assert_eq!(
        td_a, td_a_fmt,
        "@typedef reformatting must keep fingerprint"
    );

    // `@returns {{ ... }}` -> PropertySignature
    let prop_a = fp_of(
        "/**\n * @returns {{\n *   count: number\n * }}\n */\nexport function f() { return { count: 1 }; }\n",
        SyntaxKind::PropertySignature,
    );
    let prop_b = fp_of(
        "/**\n * @returns {{\n *   count: string\n * }}\n */\nexport function f() { return { count: 1 }; }\n",
        SyntaxKind::PropertySignature,
    );
    assert_ne!(
        prop_a, EMPTY_SHA256,
        "@returns property must not hash empty bytes"
    );
    assert_ne!(
        prop_a, prop_b,
        "@returns property edit must change fingerprint"
    );

    // `@type {import("./a").Alpha}` -> ImportType
    let imp_a = fp_of(
        "/** @type {import(\"./a\").Alpha} */\nexport const x = null;\n",
        SyntaxKind::ImportType,
    );
    let imp_b = fp_of(
        "/** @type {import(\"./a\").Beta} */\nexport const x = null;\n",
        SyntaxKind::ImportType,
    );
    assert_ne!(
        imp_a, EMPTY_SHA256,
        "@type import() must not hash empty bytes"
    );
    assert_ne!(imp_a, imp_b, "@type import() edit must change fingerprint");
}

#[test]
fn compact_empty_tuples_handles_template_literal_types() {
    assert_eq!(
        compact_empty_tuples("`${A extends [\n] ? \"yes\" : \"no\"}`"),
        "`${A extends [] ? \"yes\" : \"no\"}`"
    );
    assert_eq!(
        compact_empty_tuples("`${K extends \"`\" ? \"a\" : \"b\"}` | [\n]"),
        "`${K extends \"`\" ? \"a\" : \"b\"}` | []"
    );
}

#[test]
fn semantic_fingerprint_tracks_changes_after_unclosed_jsx_attribute() {
    let fp_tsx = |source: &str| {
        let prog = open_from_files(map(&[("a.tsx", source)]), None).unwrap();
        prog.with_session(|s| {
            let file = s.file_for_path("a.tsx").unwrap();
            let root = s.ast().file_root_node(file);
            s.node_semantic_fingerprint(root)
        })
    };
    assert_ne!(
        fp_tsx("export const el = <p t=\"abc;\nf(\"//a\");\n"),
        fp_tsx("export const el = <p t=\"abc;\nf(\"//b\");\n"),
    );
}
