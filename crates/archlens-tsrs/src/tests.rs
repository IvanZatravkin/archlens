use std::collections::BTreeMap;

use super::*;

mod checker;
mod config;
mod resolution;

fn map(entries: &[(&str, &str)]) -> BTreeMap<String, String> {
    entries
        .iter()
        .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
        .collect()
}

#[test]
fn producer_identity_includes_version_and_bundled_lib_hash() {
    let digest = bundled_libs_sha256();
    assert_eq!(digest.len(), 64);
    assert!(producer_identity().starts_with("tsrs/7.1.0:libs-ts7-7.1.2-"));
}

#[test]
fn deeply_nested_sources_do_not_abort() {
    let plus_20k = format!("export const x = {}1;\n", "1+".repeat(20_000));
    let paren_20k = format!(
        "export const x = {}1{};\n",
        "(".repeat(20_000),
        ")".repeat(20_000)
    );
    let arr_20k = format!(
        "export const x = {}1{};\n",
        "[".repeat(20_000),
        "]".repeat(20_000)
    );
    let template_4200 = format!(
        "export const x = {}1{};\n",
        "`${".repeat(4_200),
        "}`".repeat(4_200)
    );
    let mut elseif_20k = String::from("export function f(x: number) { if (x === 0) return 0;");
    for i in 1..=20_000 {
        elseif_20k.push_str(&format!(" else if (x === {i}) return {i};"));
    }
    elseif_20k.push_str(" return -1; }\n");

    for (label, file, src) in [
        ("plus_20k", "a.ts", plus_20k),
        ("paren_20k", "a.ts", paren_20k),
        ("arr_20k", "a.ts", arr_20k),
        ("template_4200", "a.ts", template_4200),
        ("elseif_20k", "a.ts", elseif_20k),
    ] {
        let err = open_from_files(map(&[(file, &src)]), None)
            .err()
            .unwrap_or_else(|| panic!("{label} should be rejected with a clear limit"));
        let msg = err.to_string();
        assert!(
            msg.contains(file) && msg.contains("limit"),
            "{label}: {msg}"
        );
    }

    // Flat wide constructs (including without semicolons and with generics) must succeed.
    let consts_9k: String = (0..9_000)
        .map(|i| format!("export const CODE_{i} = {i}\n"))
        .collect();
    let fields_9k = format!(
        "export class Fields {{\n{}}}\n",
        (0..9_000)
            .map(|i| format!("  field_{i} = {i}\n"))
            .collect::<String>()
    );
    let aliases_9k: String = (0..9_000)
        .map(|i| format!("export type T_{i} = Array<number>\n"))
        .collect();
    let union_10k = format!(
        "export type WideUnion = {}\n",
        (0..10_000)
            .map(|i| format!("'m{i}'"))
            .collect::<Vec<_>>()
            .join(" | ")
    );
    let array_20k = format!(
        "export const wideArray = [{}]\n",
        (0..20_000)
            .map(|i| i.to_string())
            .collect::<Vec<_>>()
            .join(", ")
    );
    let jsx_2k = format!(
        "export const x = {}hi{};\n",
        "<div>".repeat(2_000),
        "</div>".repeat(2_000)
    );
    let regexes = format!(
        "export const rs = [{}];\n",
        (0..5_000).map(|_| "/[(]/").collect::<Vec<_>>().join(",")
    );
    let template_table = format!(
        "export const rows = [\n{}\n];\n",
        (0..4_100)
            .map(|i| format!("  `row-${{{i}}}`,"))
            .collect::<Vec<_>>()
            .join("\n")
    );
    let template_multi_interp = format!(
        "export const rows = [\n{}\n];\n",
        (0..2_500)
            .map(|i| format!("  `a-${{{i}}}-b-${{{}}}-c`,", i + 1))
            .collect::<Vec<_>>()
            .join("\n")
    );
    for (label, file, src) in [
        ("consts_9k", "a.ts", consts_9k),
        ("fields_9k", "a.ts", fields_9k),
        ("aliases_9k", "a.ts", aliases_9k),
        ("union_10k", "a.ts", union_10k),
        ("array_20k", "a.ts", array_20k),
        ("jsx_2k", "a.tsx", jsx_2k),
        ("regexes", "a.ts", regexes),
        ("template_table", "a.ts", template_table),
        ("template_multi_interp", "a.ts", template_multi_interp),
    ] {
        let prog = open_from_files(map(&[(file, &src)]), None)
            .unwrap_or_else(|e| panic!("{label} should succeed: {e}"));
        prog.with_session(|s| {
            let fid = s.file_for_path(file).unwrap();
            assert!(!s.ast().collect_preorder(fid).is_empty(), "{label}");
        });
    }
}

#[test]
fn nested_with_ts_stack_reuses_thread() {
    let (outer_id, inner_id) = with_ts_stack(|| {
        let outer = std::thread::current().id();
        let inner = with_ts_stack(|| std::thread::current().id());
        (outer, inner)
    });
    assert_eq!(outer_id, inner_id);
}
