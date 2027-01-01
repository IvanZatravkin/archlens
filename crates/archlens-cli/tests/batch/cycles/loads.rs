use std::fs;

use serde_json::{Value, json};
use tempfile::tempdir;

use super::{git, run_batch};

#[derive(Debug)]
enum Load {
    Runtime,
    Inline,
    Overlap,
    BrokenConfig,
    MissingReference,
    Type,
    Gap,
    Ignored,
    Asset(&'static str),
}

use Load::*;

fn module_pairs() -> (tempfile::TempDir, [String; 2]) {
    let dir = tempdir().unwrap();
    let repo = dir.path();
    git(repo, &["init", "-q"]);
    let mut references = Vec::new();
    for (i, (source, expected)) in CASES.iter().enumerate() {
        let folder = repo.join(i.to_string());
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("a.ts"), source).unwrap();
        match expected {
            Asset(name) => fs::write(folder.join(name), "{}").unwrap(),
            Overlap => fs::write(folder.join("tsconfig.json"), "{}").unwrap(),
            BrokenConfig => fs::write(folder.join("tsconfig.json"), "not json").unwrap(),
            MissingReference => references.push(json!({"path":format!("./{i}")})),
            _ => {}
        }
    }
    let configs = json!({
        "tsconfig.base.json": {"compilerOptions":{"verbatimModuleSyntax":true}},
        "on.json": {"extends":"./tsconfig.base.json","references":references},
        "off.json": {
            "extends":"./tsconfig.base.json","references":references,
            "compilerOptions":{"verbatimModuleSyntax":false}
        }
    });
    for (name, config) in configs.as_object().unwrap() {
        fs::write(repo.join(name), config.to_string()).unwrap();
    }
    let heads = ["", "import './a.ts';"].map(|edge| {
        for i in 0..CASES.len() {
            let body = format!("{edge} export type B = number");
            fs::write(repo.join(format!("{i}/b.ts")), body).unwrap();
        }
        git(repo, &["add", "."]);
        git(repo, &["commit", "-qm", "module pairs"]);
        git(repo, &["rev-parse", "HEAD"])
    });
    (dir, heads)
}

macro_rules! with_loader {
    ($source:literal) => {
        concat!(
            "import {createRequire} from 'node:module'; const load=createRequire(import.meta.url); ",
            $source
        )
    };
}

const INLINE: &str = "import {type B} from './b.ts'";
const CASES: &[(&str, Load)] = &[
    (with_loader!("load('./b.ts')"), Runtime),
    (
        "import {createRequire as make} from 'module'; make(import.meta.url)('./b.ts')",
        Runtime,
    ),
    (
        "import * as m from 'node:module'; const read=m.createRequire(import.meta.url); read('./b.ts')",
        Runtime,
    ),
    (
        "import m from 'node:module'; m.createRequire(import.meta.url)('./b.ts')",
        Runtime,
    ),
    (
        "const {createRequire}=require('node:module'); const load=createRequire(__filename); load('./b.ts')",
        Runtime,
    ),
    (
        "import {Module} from 'node:module'; Module.createRequire(import.meta.url)('./b.ts')",
        Runtime,
    ),
    (
        "const {Module}=require('node:module'); Module.createRequire(__filename)('./b.ts')",
        Runtime,
    ),
    (
        "import m from 'node:module'; const {createRequire}=m; createRequire(import.meta.url)('./b.ts')",
        Runtime,
    ),
    (
        "const ns=require('node:module'); const {createRequire:read}=ns; read(__filename)('./b.ts')",
        Runtime,
    ),
    (
        "export {}; const {createRequire}=await import('node:module'); createRequire(import.meta.url)('./b.ts')",
        Runtime,
    ),
    (
        "process.getBuiltinModule('node:module')!.createRequire(import.meta.url)('./b.ts')",
        Runtime,
    ),
    ("module.require('./b.ts')", Runtime),
    ("import b = require('./b.ts'); export {b}", Runtime),
    ("import(`./b.ts`)", Runtime),
    ("export * as b from './b.ts'", Runtime),
    ("new Worker(new URL('./b.ts', import.meta.url))", Runtime),
    (
        "import wt from 'node:worker_threads'; const {Worker}=wt; new Worker(new URL('./b.ts', import.meta.url))",
        Runtime,
    ),
    (
        "new SharedWorker(new URL('./b.ts', import.meta.url))",
        Runtime,
    ),
    (
        "import {Worker as W} from 'node:worker_threads'; new W(new URL('./b.ts', import.meta.url))",
        Runtime,
    ),
    (INLINE, Inline),
    ("export {type B} from './b.ts'", Inline),
    (INLINE, Overlap),
    (INLINE, BrokenConfig),
    (INLINE, MissingReference),
    ("import type {B} from './b.ts'", Type),
    ("export type {B} from './b.ts'", Type),
    (with_loader!("pass(load)"), Gap),
    (
        "import {createRequire} from 'node:module'; let load=createRequire(import.meta.url); load=f; load('./b.ts')",
        Gap,
    ),
    (
        "import {createRequire} from 'node:module'; const require=createRequire('/other/a.js'); require('./b.ts')",
        Gap,
    ),
    (with_loader!("load(path)"), Gap),
    ("new Worker('./b.ts')", Gap),
    ("importScripts('./b.ts')", Gap),
    ("navigator.serviceWorker.register('./b.ts')", Gap),
    ("window.navigator.serviceWorker['register']('./b.ts')", Gap),
    (
        "import {register} from 'node:module'; register('./b.ts', import.meta.url)",
        Gap,
    ),
    (
        "import {createRequireFromPath} from 'node:module'; createRequireFromPath(__filename)('./b.ts')",
        Gap,
    ),
    ("pass(require)", Gap),
    ("const r=module.require; r('./b.ts')", Gap),
    (
        "const {require:loadModule}=module; loadModule('./b.ts')",
        Gap,
    ),
    ("pass(module.require)", Gap),
    ("module.require.call(module, './b.ts')", Gap),
    ("const obj={require}; obj.require('./b.ts')", Gap),
    ("export {require}", Gap),
    ("require.main?.require('./b.ts')", Gap),
    (
        "import {createRequire} from 'node:module'; const make=createRequire; make(import.meta.url)('./b.ts')",
        Gap,
    ),
    (
        "const W=Worker; new W(new URL('./b.ts', import.meta.url))",
        Gap,
    ),
    (with_loader!("export type {load}"), Ignored),
    (with_loader!("export {type load}"), Ignored),
    ("require.main === module", Ignored),
    (
        "function f(module, Worker){pass(module.require, Worker)}",
        Ignored,
    ),
    (with_loader!("function f(load){load('./b.ts')}"), Ignored),
    ("function f(require){require('./b.ts')}", Ignored),
    ("require.resolve('./b.ts')", Ignored),
    ("import.meta.resolve('./b.ts')", Ignored),
    ("new URL('./b.ts', import.meta.url)", Ignored),
    (
        "import x from './x.json' with {type:'json'}",
        Asset("x.json"),
    ),
    ("import x from './x.json'", Asset("x.json")),
    ("import './x.css'", Asset("x.css")),
    ("import './x.txt'", Asset("x.txt")),
    ("import './x.wasm'", Asset("x.wasm")),
];

#[test]
fn runtime_loads_close_cycles_only_with_a_return_edge() {
    let (dir, [open, closed]) = module_pairs();
    let questions = json!([
        {"id":"cycles","query":[["files","**/*.ts"],["cycles",{"details":true}]]},
        {"id":"links","query":[["files","**/a.ts"],["links"]]},
        {"id":"forward","query":[["files","**/a.ts"],["imports",{"typeOnly":false}]]},
        {"id":"reverse","query":[["files","**/b.ts"],["importedBy",{"typeOnly":false}]]},
        {"id":"walk","query":[["files","**/a.ts"],["reachable",{"typeOnly":false}]]},
        {"id":"types","query":[["files","**/a.ts"],["imports",{"typeOnly":true}]]}
    ]);
    for (project, head) in [
        ("on.json", &open),
        ("on.json", &closed),
        ("off.json", &closed),
    ] {
        let back = head == &closed;
        let verbatim = project == "on.json";
        let output = run_batch(dir.path(), head, project, questions.clone());
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let reply: Value = serde_json::from_slice(&output.stdout).unwrap();
        let rows = &reply["results"];
        let items = |n: usize| rows[n]["items"].as_array().unwrap().iter();
        let has = |n, path: &str| items(n).any(|item| item["location"]["file"] == path);
        assert_eq!(rows[0]["counts"][0], CASES.len() * 2);
        for (i, (source, expected)) in CASES.iter().enumerate() {
            let a = format!("{i}/a.ts");
            let b = format!("{i}/b.ts");
            let label = format!("{project} back={back} {expected:?} {source}");
            let gaps = |n: usize| {
                rows[n]["limits"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|g| g["location"]["file"] == a && g["specifier"].is_string())
            };
            if let Asset(name) = expected {
                let target = format!("{i}/{name}");
                let linked =
                    items(1).any(|x| x["location"]["file"] == a && x["attrs"]["target"] == target);
                let specifier = format!("./{name}");
                let named = gaps(1).any(|g| g["specifier"] == specifier);
                assert!(linked || named, "{label}");
                continue;
            }
            let reason = match expected {
                Gap => Some("computed"),
                BrokenConfig | MissingReference => Some("unknown"),
                Overlap if verbatim => Some("unknown"),
                _ => None,
            };
            for (n, query) in [(0, "cycles"), (1, "links")] {
                let actual = gaps(n).next().map(|g| g["reason"].as_str().unwrap());
                assert_eq!(actual, reason, "{query} {label}");
            }
            let runtime = matches!(expected, Runtime) || matches!(expected, Inline) && verbatim;
            let pair = json!([a, b]);
            let cycle = items(0).any(|x| x["attrs"]["members"] == pair);
            assert_eq!(cycle, runtime && back, "{label}");
            assert_eq!(has(2, &b), runtime, "imports {label}");
            assert_eq!(has(3, &a), runtime, "importedBy {label}");
            assert_eq!(has(4, &b), runtime, "reachable {label}");
            let typed = matches!(
                expected,
                Inline | Type | Overlap | BrokenConfig | MissingReference
            );
            assert_eq!(has(5, &b), typed, "type imports {label}");
            let link = items(1).find(|x| x["attrs"]["target"] == b);
            assert_eq!(link.is_some(), runtime || typed, "target {label}");
            if let Some(link) = link {
                assert_eq!(link["attrs"]["namesOnlyTypes"], typed, "{label}");
                if reason.is_none() {
                    assert_eq!(link["attrs"]["typeOnly"], !runtime, "{label}");
                }
            }
        }
    }
}
