use std::{fs, path::Path};

use serde_json::{Value, json};
use tempfile::tempdir;

use super::{git, run_batch};

// Each form must distinguish an allowed target, a forbidden twin, and a missing
// target. The two createRequire cases have a captured namesake at the wrong base.
const CASES: &[(&str, &str, &str)] = &[
    (
        "import {type Petal} from '../garden/@.ts'",
        "garden/@.ts",
        "",
    ),
    (
        "export {type Petal} from '../garden/@.ts'",
        "garden/@.ts",
        "",
    ),
    (
        "import {createRequire} from 'node:module'; const read=createRequire(new URL('../garden/',import.meta.url)); read('./@.ts')",
        "garden/@.ts",
        "",
    ),
    (
        "import {createRequire} from 'node:module'; createRequire(new URL('../garden/stub.js',import.meta.url))('./@.ts')",
        "garden/@.ts",
        "",
    ),
    (
        "const door=new URL('../garden/@.ts',import.meta.url); new Worker(door)",
        "garden/@.ts",
        "",
    ),
    (
        "const path='../garden/@.ts'; new Worker(new URL(path,import.meta.url))",
        "garden/@.ts",
        "",
    ),
    (
        "const address=(path:string)=>new URL(path,import.meta.url); new Worker(address('../garden/@.ts'))",
        "garden/@.ts",
        "",
    ),
    (
        "const route='/@.js'; new Worker(route)",
        "hatch/public/@.js",
        "publicDir",
    ),
    (
        "const route='/@.js'; import(route)",
        "hatch/public/@.js",
        "publicDir",
    ),
    (
        "new Worker('/@.worker.js')",
        "hatch/public/@.worker.js",
        "publicDir/heredoc",
    ),
    ("import('/@.mjs')", "hatch/@.mjs", "publicDir/copy"),
    (
        "import('/glue_@.js')",
        "hatch/public/glue_@.js",
        "publicDir/wasm-bindgen",
    ),
];

const UNCERTAIN: &[&str] = &[
    "import('/shared.mjs')",
    "import('/clash.mjs')",
    "import('/sym.mjs')",
    "import('/consumer.mjs')",
    "let route='/red.js'; import(route)",
    "const address=(path:string)=>new URL(path,import.meta.url); new Worker(address(runtime))",
    "const door=new URL('../garden/red.ts',import.meta.url); change(door); new Worker(door)",
    "import {Worker} from 'node:worker_threads'; new Worker('/red.js')",
    "import {createRequire} from 'node:module'; createRequire(new URL(folder, import.meta.url))('./red.ts')",
    "import {createRequire} from 'node:module'; function f(URL){createRequire(new URL('../garden/', import.meta.url))('./red.ts')}",
];

fn seed(repo: &Path) {
    let put = |path: &str, body: &str| fs::write(repo.join(path), body).unwrap();
    for folder in ["src", "garden", "hatch/public"] {
        fs::create_dir_all(repo.join(folder)).unwrap();
    }
    put(
        "tsconfig.json",
        r#"{"compilerOptions":{"verbatimModuleSyntax":true,"allowJs":true,"jsx":"preserve"}}"#,
    );
    put(
        "src/bloom.tsx",
        "const Petal = () => null, ui = { Petal };\nexport const view = <div>\n<Petal/>\n<ui.Petal/>\n</div>;",
    );
    put(
        "rsbuild.config.ts",
        "import {defineConfig} from '@rsbuild/core'; export default defineConfig({ server: { publicDir: { name: 'hatch/public' } } })",
    );
    let mut script = String::from("#!/bin/bash\ncd \"$(dirname \"$0\")\"\n");
    for color in ["blue", "red", "missing"] {
        let mut peer = String::from("export type Petal = number;\n");
        for (i, (source, target, _)) in CASES.iter().enumerate() {
            put(
                &format!("src/{color}-{i}-case.ts"),
                &format!("{}; export {{}}", source.replace('@', color)),
            );
            if color == "red" && *target == "garden/@.ts" {
                peer.push_str(&format!("import '../src/red-{i}-case.ts';\n"));
            }
        }
        put(&format!("src/{color}.ts"), "export type Petal = number");
        if color == "missing" {
            continue;
        }
        put(&format!("garden/{color}.ts"), &peer);
        put(&format!("hatch/public/{color}.js"), "export {}");
        put(&format!("hatch/{color}.mjs"), "export {}");
        script.push_str(&format!(
            "cat > public/{color}.worker.js <<'JS'\nexport {{}};\nJS\ncp {color}.mjs public/{color}.mjs\ncp {color}.mjs public/shared.mjs\n"
        ));
    }
    script.push_str("for m in blue red; do\n  wasm-bindgen --target web --out-dir public --out-name \"glue_$m\" \"$OUT/something_$m.wasm\"\ndone\n");
    put("hatch/clash.mjs", "export {}");
    put("hatch/consumer.mjs", "import './red.mjs'");
    script.push_str("cp blue.mjs public/clash.mjs\ncp clash.mjs public/\ncp blue.mjs public/sym.mjs\nln -sf ../red.mjs public/sym.mjs\ncp consumer.mjs public/consumer.mjs\n");
    put("hatch/generate.sh", &script);
    for (i, source) in UNCERTAIN.iter().enumerate() {
        put(
            &format!("src/uncertain-{i}-case.ts"),
            &format!("{source}; export {{}}"),
        );
    }
}

fn at<'a>(rows: &'a Value, field: &str, file: &str) -> Vec<&'a Value> {
    rows[field]
        .as_array()
        .unwrap()
        .iter()
        .filter(|x| {
            x["location"]["file"] == file
                && x["name"] != "node:module"
                && x["name"] != "node:worker_threads"
        })
        .collect()
}

fn answers(repo: &Path, head: &str, questions: Value) -> Value {
    let output = run_batch(repo, head, "tsconfig.json", questions);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let reply: Value = serde_json::from_slice(&output.stdout).unwrap();
    reply["results"].clone()
}

fn assert_redirects_stay_unknown(repo: &Path) {
    let config = repo.join("rsbuild.config.ts");
    let original = fs::read_to_string(&config).unwrap();
    for (prefix, command) in [
        ("", "node build.mjs && cp red.mjs public/blue.js"),
        ("base: '/sub/',", ""),
    ] {
        fs::write(
            &config,
            original.replace("publicDir:", &format!("{prefix} publicDir:")),
        )
        .unwrap();
        fs::write(
            repo.join("hatch/extra.sh"),
            format!("cd \"$(dirname \"$0\")\"\n{command}\n"),
        )
        .unwrap();
        fs::write(repo.join("src/redirect.ts"), "new Worker('/blue.js')").unwrap();
        git(
            repo,
            &[
                "add",
                "src/redirect.ts",
                "hatch/extra.sh",
                "rsbuild.config.ts",
            ],
        );
        git(repo, &["commit", "-qm", "redirect served URL"]);
        let head = git(repo, &["rev-parse", "HEAD"]);
        let query = json!([{"id":"redirect","query":[["files","src/redirect.ts"],["links"]]}]);
        let rows = answers(repo, &head, query);
        assert_eq!(rows[0]["items"], json!([]));
        assert_eq!(rows[0]["limits"][0]["specifier"], "/blue.js");
    }
}

#[test]
fn runtime_boundaries_distinguish_allowed_forbidden_and_unknown() {
    let dir = tempdir().unwrap();
    let repo = dir.path();
    git(repo, &["init", "-q"]);
    seed(repo);
    git(
        repo,
        &[
            "add",
            "src",
            "garden",
            "hatch",
            "tsconfig.json",
            "rsbuild.config.ts",
        ],
    );
    git(repo, &["commit", "-qm", "runtime boundaries"]);
    let head = git(repo, &["rev-parse", "HEAD"]);
    let questions = json!([
        {"id":"links","query":[["files","src/*-case.ts"],["links"]]},
        {"id":"cycles","query":[["files",["src/*-case.ts","garden/*.ts"]],["cycles",{"details":true}]]},
        {"id":"plain","query":[["files","src/*-case.ts"],["cycles"]]},
        {"id":"clean","query":[["files","garden/blue.ts"],["cycles"]]}
    ]);
    let results = answers(repo, &head, questions);
    let links = &results[0];
    let cycles = &results[1];
    assert_eq!(results[3]["limits"], json!([]));
    let mut members = vec!["garden/red.ts".to_string()];
    let unknown = |file: &str| {
        assert!(
            at(links, "items", file).is_empty(),
            "unexpected target for {file}"
        );
        for rows in [links, cycles] {
            let gaps = at(rows, "limits", file);
            assert!(
                gaps.iter()
                    .any(|x| x["reason"].is_string() && x["specifier"].is_string()),
                "no named gap for {file}: {gaps:?}"
            );
        }
    };
    for (i, (source, target, route)) in CASES.iter().enumerate() {
        if *target == "garden/@.ts" {
            members.push(format!("src/red-{i}-case.ts"));
        }
        for color in ["blue", "red"] {
            let file = format!("src/{color}-{i}-case.ts");
            let items = at(links, "items", &file);
            assert_eq!(items.len(), 1, "{file} {source}: {items:?}");
            let attrs = &items[0]["attrs"];
            assert_eq!(attrs["target"], target.replace('@', color), "{source}");
            assert_eq!(attrs["typeOnly"], false, "{source}");
            let forbidden = attrs["target"].as_str().unwrap().contains("red.");
            assert_eq!(forbidden, color == "red", "{source}");
            if !route.is_empty() {
                assert_eq!(attrs["inferredFrom"], *route, "{source}");
            }
            if matches!(*route, "publicDir/heredoc" | "publicDir/wasm-bindgen") {
                for row in [cycles, &results[2]] {
                    let gaps = at(row, "limits", attrs["target"].as_str().unwrap());
                    assert!(
                        gaps.iter().any(|g| g["kind"] == "not-collected"),
                        "{file}: {gaps:?}"
                    );
                }
            }
            for rows in [links, cycles] {
                let gaps = at(rows, "limits", &file);
                assert!(gaps.is_empty(), "{source}: {gaps:?}");
            }
        }
        unknown(&format!("src/missing-{i}-case.ts"));
    }
    for i in 0..UNCERTAIN.len() {
        unknown(&format!("src/uncertain-{i}-case.ts"));
    }
    members.sort();
    assert_eq!(cycles["items"].as_array().unwrap().len(), 1);
    assert_eq!(cycles["items"][0]["attrs"]["members"], json!(members));

    let sites = answers(
        repo,
        &head,
        json!([
            {"id":"default","query":[["files","src/bloom.tsx"],["sites",{"kind":"jsx"}]]},
            {"id":"tags","query":[["files","src/bloom.tsx"],["sites",{"kind":"jsx","includeIntrinsic":true}]]}
        ]),
    );
    let lines = |i: usize| {
        at(&sites[i], "items", "src/bloom.tsx")
            .iter()
            .map(|item| item["location"]["line"].as_u64().unwrap())
            .collect::<Vec<_>>()
    };
    assert_eq!(lines(0), [3, 4]);
    assert_eq!(lines(1), [2, 3, 4]);
    assert_redirects_stay_unknown(repo);
}
