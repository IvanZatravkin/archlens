use std::fs;
use std::path::Path;

use archlens_core::connectors::checks::sha256_hex;
use serde_json::{Value, json};

use super::{cli, git};

fn changed_function_inputs(root: &Path, query: &str) -> (String, String) {
    let repo = root.join("repo");
    fs::create_dir(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    fs::write(repo.join("tsconfig.json"), "{}").unwrap();
    let names = ["warm", "untouched", "hot", "covered", "missing"];
    let source = |n| {
        names
            .iter()
            .map(|name| {
                let value = if *name == "untouched" { 0 } else { n };
                format!("function {name}() {{ return {value}; }}\n")
            })
            .collect::<String>()
    };
    let commit = |text: &str| {
        fs::write(repo.join("a.ts"), text).unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-qm", "fixture"]);
        git(&repo, &["rev-parse", "HEAD"])
    };
    let base = commit(&source(1));
    let text = source(2);
    let head = commit(&text);

    // V8 starts lines at zero. Istanbul starts them at one and omits the last counter.
    let mut nodes = Vec::new();
    let mut functions = json!({});
    for (i, line) in text.lines().enumerate() {
        let column = line.find('{').unwrap();
        nodes.push(json!({"id":i+1, "callFrame":{
            "functionName":names[i], "url":"a.ts", "lineNumber":i, "columnNumber":column
        }}));
        functions[i.to_string()] = json!({"loc":{
            "start":{"line":i+1,"column":column},
            "end":{"line":i+1,"column":line.len()}
        }});
    }
    let write = |path: &str, value: Value| {
        let bytes = serde_json::to_vec(&value).unwrap();
        fs::write(root.join(path), &bytes).unwrap();
        sha256_hex(&bytes)
    };
    fs::write(root.join("a.ts"), &text).unwrap();
    let profile = write(
        "p.cpuprofile",
        json!({
            "nodes":nodes,"samples":[1,2,3,4,5],"timeDeltas":[20,90,35,80,70]
        }),
    );
    let runtime = write(
        "runtime.json",
        json!({
            "schemaVersion":1,"revision":head,"cpuProfilePath":"p.cpuprofile","cpuProfileSha256":profile,
            "bundles":[{"bundlePath":"a.ts","sha256":sha256_hex(text.as_bytes())}]
        }),
    );
    let coverage = write(
        "counts.json",
        json!({"/build/a.ts":{
            "fnMap":functions, "f":{"0":1,"1":0,"2":0,"3":8}, "s":{}
        }}),
    );
    write(
        "inputs.json",
        json!({"schemaVersion":1,"revision":head,"inputs":[
            {"kind":"runtime","path":"runtime.json","sha256":runtime},
            {"kind":"istanbul-coverage","path":"counts.json","sha256":coverage}
        ]}),
    );
    fs::write(root.join("recipe.json"), query).unwrap();
    (base, head)
}

fn assert_query_result(result: &Value) -> (Vec<String>, String) {
    let items = result["items"].as_array().unwrap();
    assert_eq!(items.len(), 2, "{result}");
    let mut labels = Vec::new();
    for (item, (name, us, hits)) in items.iter().zip([("hot", 35, 0), ("warm", 20, 1)]) {
        assert_eq!(item["name"], name);
        assert_eq!(item["location"]["file"], "a.ts");
        assert_eq!(item["attrs"]["cpu.selfUs"], us);
        assert_eq!(item["attrs"]["test.hits"], hits);
        let id = item["id"].as_str().unwrap();
        assert!(id.contains(&format!("#{name}@")), "{id}");
        let line = item["location"]["line"].as_u64().unwrap();
        labels.push(format!("{name} (a.ts:{line})"));
    }
    let gap = result["unmeasured"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["family"] == "istanbul-by-function")
        .unwrap();
    assert_eq!(gap["provider"], "istanbul-coverage");
    let ids = gap["ids"].as_array().unwrap();
    assert_eq!(ids.len(), 1);
    let missing = ids[0].as_str().unwrap();
    assert!(missing.contains("#missing@"), "{missing}");
    (labels, missing.to_owned())
}

fn assert_report_facts(facts: &str, items: &[Value], missing: &str) {
    let (_, rows) = facts
        .split_once("Query rows:\nfile\tname\tattributes\n")
        .unwrap();
    let actual: Vec<_> = rows
        .lines()
        .take_while(|line| line.starts_with("a.ts\t"))
        .collect();
    assert_eq!(
        actual,
        [
            format!("a.ts\thot\t{}", items[0]["attrs"]),
            format!("a.ts\twarm\t{}", items[1]["attrs"]),
        ]
    );
    assert!(
        rows.lines()
            .any(|line| line == format!("not measured\tistanbul-coverage\ttest\t{missing}")),
        "{rows}"
    );
}

fn assert_report_rendering(
    root: &Path,
    facts: &str,
    query: &str,
    labels: &[String],
    missing: &str,
    run: &impl Fn(&[&str]) -> String,
) {
    let binding = facts.lines().take(3).collect::<Vec<_>>().join("\n");
    let query: Value = serde_json::from_str(query).unwrap();
    let report = format!(
        "format: archlens-report/1\n{binding}\ntitle: Sampled time\nbarPicture:\n  query: {query}\n  value: cpu.selfUs\n  unit: microseconds\n"
    );
    fs::write(root.join("report.yaml"), report).unwrap();
    run(&[
        "report",
        "check",
        "--no-cache",
        "--report",
        "report.yaml",
        "--render",
        "--out",
        "out",
    ]);
    let text = fs::read_to_string(root.join("out/report.txt")).unwrap();
    let html = fs::read_to_string(root.join("out/report.html")).unwrap();
    let bars = format!(
        "Value: cpu.selfUs (microseconds)\nBars:\n{}\t35 microseconds\n{}\t20 microseconds\nUnmeasured by family:",
        labels[0], labels[1]
    );
    assert!(text.contains(&bars), "{text}");
    let section = html
        .split_once(r#"<section class="picture query-bars">"#)
        .unwrap()
        .1
        .split_once("</section>")
        .unwrap()
        .0;
    let rendered: Vec<_> = section
        .split("target=\"_blank\" aria-label=\"")
        .skip(1)
        .map(|s| s.split_once('"').unwrap().0)
        .collect();
    assert_eq!(
        rendered,
        [
            format!("{}: 35 microseconds", labels[0]),
            format!("{}: 20 microseconds", labels[1])
        ]
    );
    for output in [text.as_str(), section] {
        assert!(
            output.contains("istanbul-by-function: 1 items not measured"),
            "{output}"
        );
        assert!(output.contains(missing), "{output}");
    }
}

#[test]
fn changed_functions_keep_cpu_rank_and_unknown_coverage_in_queries_facts_and_bars() {
    const QUERY: &str = r#"{"v":1,"steps":[
  ["extensions",{"kind":"changed-function"}],["join","declaration"],
  ["attach",{"kind":"cpu-profile-by-function","as":"cpu"}],
  ["attach",{"kind":"istanbul-by-function","as":"test"}],
  ["where",{"gt":{"cpu.selfUs":0},"lte":{"test.hits":1}}],
  ["orderBy",{"attr":"cpu.selfUs","direction":"desc"}],["limit",10]
]}"#;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let (base, head) = changed_function_inputs(root, QUERY);
    let run = |args: &[&str]| {
        cli(
            root,
            args,
            &[
                "--repo",
                "repo",
                "--base",
                &base,
                "--head",
                &head,
                "--inputs",
                "inputs.json",
            ],
        )
    };
    let result: Value = serde_json::from_str(&run(&["query", "--query", "@recipe.json"])).unwrap();
    let (labels, missing) = assert_query_result(&result);
    let facts = run(&["report", "facts", "--no-cache", "--query", "@recipe.json"]);
    assert_report_facts(&facts, result["items"].as_array().unwrap(), &missing);
    assert_report_rendering(root, &facts, QUERY, &labels, &missing, &run);
}

#[test]
fn ts_class_callables_count_and_join_standalone_v8_coverage_while_fields_and_types_stay_out() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let repo = root.join("repo");
    fs::create_dir(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    fs::write(repo.join("tsconfig.json"), "{}").unwrap();
    let make_src = |n: u32| {
        format!(
            "export interface Shape {{\n  id: string;\n  check(): number;\n}}\nexport class Counter {{\n  count = {n};\n  constructor() {{ this.count = {n}; }}\n  step() {{ return this.count + {n}; }}\n  get value() {{ return this.count + {n}; }}\n  set value(v: number) {{ this.count = v + {n}; }}\n}}\n"
        )
    };
    let commit = |text: &str| {
        fs::write(repo.join("a.ts"), text).unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-qm", "fixture"]);
        git(&repo, &["rev-parse", "HEAD"])
    };
    let base = commit(&make_src(1));
    let head_src = make_src(2);
    let head = commit(&head_src);

    let js = "export class Counter {\n  constructor() { this.count = 2; }\n  step() { return this.count + 2; }\n  get value() { return this.count + 2; }\n  set value(v) { this.count = v + 2; }\n}\n";
    // Line 0->4:0, 1:2->6:2, 2:2->7:2, 3:2->8:2, 4:2->9:2, 5:0->10:0
    let map = json!({
        "version": 3,
        "sources": ["../a.ts"],
        "sourcesContent": [head_src],
        "mappings": "AAIA;EAEE;EACA;EACA;EACA;AACF"
    });
    let off = |needle: &str| js.find(needle).unwrap();
    let cov = json!({"result": [{
        "scriptId": "1",
        "url": "file:///repo/dist/a.js",
        "functions": [
            {"functionName": "Counter", "ranges": [{"startOffset": off("constructor"), "endOffset": off("constructor") + 33, "count": 4}]},
            {"functionName": "step", "ranges": [{"startOffset": off("step()"), "endOffset": off("step()") + 33, "count": 9}]},
            {"functionName": "get value", "ranges": [{"startOffset": off("get value"), "endOffset": off("get value") + 38, "count": 5}]},
            {"functionName": "set value", "ranges": [{"startOffset": off("set value"), "endOffset": off("set value") + 36, "count": 2}]}
        ]
    }]});
    let write = |name: &str, bytes: &[u8]| {
        fs::write(root.join(name), bytes).unwrap();
        sha256_hex(bytes)
    };
    fs::create_dir_all(root.join("dist")).unwrap();
    let cov_sha = write("v8-cov.json", &serde_json::to_vec(&cov).unwrap());
    let js_sha = write("dist/a.js", js.as_bytes());
    let map_sha = write("dist/a.js.map", &serde_json::to_vec(&map).unwrap());
    let manifest = json!({
        "schemaVersion": 1,
        "revision": head,
        "inputs": [
            {"kind": "v8-coverage", "path": "v8-cov.json", "sha256": cov_sha},
            {"kind": "bundle", "path": "dist/a.js", "sha256": js_sha},
            {"kind": "source-map", "path": "dist/a.js.map", "sha256": map_sha}
        ]
    });
    fs::write(
        root.join("inputs.json"),
        serde_json::to_vec(&manifest).unwrap(),
    )
    .unwrap();

    let query = json!([
        ["extensions", {"kind": "changed-function"}],
        ["join", "declaration"],
        ["attach", {"kind": "istanbul-by-function", "as": "test"}]
    ])
    .to_string();
    let result: Value = serde_json::from_str(&cli(
        root,
        &["query", "--query", &query],
        &[
            "--repo",
            "repo",
            "--base",
            &base,
            "--head",
            &head,
            "--inputs",
            "inputs.json",
        ],
    ))
    .unwrap();
    let mut rows: Vec<(&str, &str, u64)> = result["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| {
            (
                item["subkind"].as_str().unwrap(),
                item["name"].as_str().unwrap(),
                item["attrs"]["test.hits"].as_u64().unwrap(),
            )
        })
        .collect();
    rows.sort();
    assert_eq!(
        rows,
        [
            ("constructor", "constructor", 4),
            ("getter", "value", 5),
            ("method", "step", 9),
            ("setter", "value", 2),
        ],
        "{result}"
    );
    assert!(
        result["unmeasured"].as_array().unwrap().is_empty(),
        "{result}"
    );
}
