use std::fs;

use serde_json::{Value, json};
use tempfile::tempdir;

use super::{git, run_batch};

fn import_gap<'a>(result: &'a Value, specifier: &str) -> &'a Value {
    result["limits"]
        .as_array()
        .unwrap()
        .iter()
        .find(|gap| gap["specifier"] == specifier)
        .unwrap_or_else(|| panic!("missing import gap {specifier}: {result}"))
}

fn has_declaration_import_gap(result: &Value, file: &str) -> bool {
    result["limits"].as_array().unwrap().iter().any(|gap| {
        gap["provider"] == "typescript"
            && gap["relation"] == "imports"
            && gap["kind"] == "not-collected"
            && gap["location"]["file"] == file
            && gap["detail"]
                .as_str()
                .is_some_and(|detail| detail.contains("imports"))
    })
}

fn located_import_fixture() -> (tempfile::TempDir, String) {
    let dir = tempdir().unwrap();
    git(dir.path(), &["init", "-q"]);
    fs::create_dir_all(dir.path().join("src")).unwrap();
    fs::create_dir_all(dir.path().join("packages/lib")).unwrap();
    fs::write(
        dir.path().join("tsconfig.json"),
        r#"{"compilerOptions":{"baseUrl":".","paths":{"@cycle/*":["src/*"]}}}"#,
    )
    .unwrap();
    fs::write(
        dir.path().join("tsconfig-no-base-url.json"),
        r#"{"compilerOptions":{}}"#,
    )
    .unwrap();
    fs::write(
        dir.path().join("package.json"),
        r#"{"name":"fixture","workspaces":["packages/*"],"dependencies":{"@fixture/lib":"workspace:*"}}"#,
    )
    .unwrap();
    fs::write(
        dir.path().join("packages/lib/package.json"),
        r#"{"name":"@fixture/lib","main":"index.ts"}"#,
    )
    .unwrap();
    fs::write(
        dir.path().join("packages/lib/index.ts"),
        "export const lib = 1;\n",
    )
    .unwrap();
    fs::write(
        dir.path().join("src/imports.ts"),
        "import { target } from \"@cycle/target\";\nimport type { Shape } from \"@cycle/types\";\nexport { target as forwarded } from \"@cycle/target\";\nimport { target as repeated } from \"@cycle/target\";\nimport { absentA } from \"./missing-a\"; import { absentB } from \"./missing-b\";\nimport { absent } from \"@cycle/missing\";\nimport { absent as workspace } from \"@fixture/lib/missing\";\nimport { absent as rawWorkspace } from \"@fixture/lib/missing?raw\";\nimport { absent as hashWorkspace } from \"@fixture/lib/missing#fragment\";\nimport \"outside-pkg\";\nimport(dynamicPath);\nimport type { Missing } from \"./missing-type\";\nexport const value = target;\n",
    )
    .unwrap();
    fs::write(
        dir.path().join("src/target.ts"),
        "import { value } from \"./imports\";\nexport const target = value;\n",
    )
    .unwrap();
    fs::write(
        dir.path().join("src/types.ts"),
        "export type Shape = number;\n",
    )
    .unwrap();
    fs::write(
        dir.path().join("src/declarations.d.ts"),
        "import { Missing } from \"./missing-declaration\";\nexport interface Declared { value: Missing; }\n",
    )
    .unwrap();
    git(dir.path(), &["add", "."]);
    git(dir.path(), &["commit", "-qm", "located imports fixture"]);
    let head = git(dir.path(), &["rev-parse", "HEAD"]);
    (dir, head)
}

fn assert_import_sites(linked: &Value, detailed: &Value) {
    let repeated: Vec<_> = linked["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["name"] == "@cycle/target")
        .collect();
    assert_eq!(repeated.len(), 3, "{linked}");
    assert_eq!(
        repeated
            .iter()
            .map(|item| item["location"]["line"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        [1, 3, 4]
    );
    assert!(repeated.iter().all(|item| {
        item["attrs"]["target"] == "src/target.ts"
            && item["attrs"]["external"] == false
            && item["attrs"]["typeOnly"] == false
    }));
    let type_link = linked["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["name"] == "@cycle/types")
        .unwrap();
    assert_eq!(type_link["location"]["line"], 2);
    assert_eq!(type_link["attrs"]["typeOnly"], true);
    assert!(
        linked["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["name"] != "outside-pkg")
    );

    for (specifier, reason) in [
        ("./missing-a", "local-missing"),
        ("./missing-b", "local-missing"),
        ("@cycle/missing", "local-missing"),
        ("@fixture/lib/missing", "local-missing"),
        ("outside-pkg", "unknown"),
        ("dynamicPath", "computed"),
    ] {
        assert_eq!(import_gap(linked, specifier)["reason"], reason, "{linked}");
        assert_eq!(
            import_gap(detailed, specifier)["reason"],
            reason,
            "{detailed}"
        );
    }
    let first = import_gap(detailed, "./missing-a");
    let second = import_gap(detailed, "./missing-b");
    assert_eq!(first["location"]["line"], 5);
    assert_eq!(second["location"]["line"], 5);
    let first_column = first["location"]["column"].as_u64().unwrap();
    let second_column = second["location"]["column"].as_u64().unwrap();
    assert!(first_column > 0 && second_column > 0 && first_column != second_column);
    assert_eq!(import_gap(linked, "./missing-type")["typeOnly"], true);
    assert!(
        detailed["limits"]
            .as_array()
            .unwrap()
            .iter()
            .all(|gap| gap["specifier"] != "./missing-type")
    );
}

fn assert_workspace_suffix_gaps(linked: &Value, detailed: &Value) {
    for specifier in ["@fixture/lib/missing?raw", "@fixture/lib/missing#fragment"] {
        assert!(
            linked["items"]
                .as_array()
                .unwrap()
                .iter()
                .all(|item| item["name"] != specifier)
        );
        for result in [linked, detailed] {
            assert!(matches!(
                import_gap(result, specifier)["reason"].as_str(),
                Some("unknown" | "local-missing")
            ));
        }
    }
}

fn assert_outside_package_without_base_url(repo: &std::path::Path, head: &str, links: &Value) {
    let output = run_batch(
        repo,
        head,
        "tsconfig-no-base-url.json",
        json!([{"id":"links","query":links}]),
    );
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let reply: Value = serde_json::from_slice(&output.stdout).unwrap();
    let linked = &reply["results"][0];
    let outside = linked["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["name"] == "outside-pkg")
        .unwrap();
    assert_eq!(
        outside["attrs"],
        json!({"target":null,"external":true,"typeOnly":false,"namesOnlyTypes":false})
    );
    assert_eq!(
        import_gap(linked, "outside-pkg")["reason"],
        "outside-package"
    );
}

#[test]
fn batch_links_and_detailed_cycles_keep_import_sites_and_gap_reasons() {
    let (dir, head) = located_import_fixture();
    let links = json!({"v":1,"steps":[["files","**/*.ts"],["links"]]});
    let cycles = json!({"v":1,"steps":[["files","**/*.ts"],["cycles"]]});
    let detailed = json!({"v":1,"steps":[["files","**/*.ts"],["cycles",{"details":true}]]});
    let output = run_batch(
        dir.path(),
        &head,
        "tsconfig.json",
        json!([
            {"id":"links","query":links},
            {"id":"legacy","query":cycles},
            {"id":"detailed","query":detailed}
        ]),
    );
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let reply: Value = serde_json::from_slice(&output.stdout).unwrap();
    let linked = &reply["results"][0];
    let legacy = &reply["results"][1];
    let detailed = &reply["results"][2];

    assert_import_sites(linked, detailed);
    assert_workspace_suffix_gaps(linked, detailed);
    assert_outside_package_without_base_url(dir.path(), &head, &links);
    assert!(has_declaration_import_gap(legacy, "src/declarations.d.ts"));
    assert!(!has_declaration_import_gap(
        detailed,
        "src/declarations.d.ts"
    ));
    assert_eq!(legacy["items"], detailed["items"]);
    assert_eq!(legacy["items"].as_array().unwrap().len(), 1);
}

fn output_fixture() -> (tempfile::TempDir, String) {
    let dir = tempdir().unwrap();
    let repo = dir.path();
    git(repo, &["init", "-q"]);
    let tests = r#"{"extends":"./tsconfig.json","include":["tests"]}"#;
    for (path, text) in [
        (
            "tsconfig.json",
            r#"{"compilerOptions":{"paths":{"leaf":["./leaf.ts"]}},"references":[{"path":"./widgets/emit.json"}]}"#,
        ),
        (
            "package.json",
            r#"{"workspaces":["widgets"],"overrides":{"tint":"file:./vendor"},"resolutions":{"**/wash":"link:./local"}}"#,
        ),
        (
            "package-lock.json",
            r#"{"lockfileVersion":3,"packages":{
                "node_modules/@types/ink":{"version":"1.0.0","resolved":"https://registry.npmjs.org/@types/ink/-/ink-1.0.0.tgz"},
                "node_modules/@types/dye":{"resolved":"https://registry.npmjs.org/@types/dye/-/dye-1.tgz"},
                "node_modules/stain":{"link":true,"resolved":"vendor"}}}"#,
        ),
        (
            "widgets/package.json",
            r#"{"name":"@sample/widgets","exports":{"./parts":"./built/parts.js"},"dependencies":{"leaf":"^1","paint":"2","redirect":"file:../local","tint":"1","wash":"1","stain":"1"}}"#,
        ),
        (
            "widgets/emit.json",
            r#"{"compilerOptions":{"rootDir":"src","outDir":"built","rootDirs":["src","built"]},"include":["src"]}"#,
        ),
        (
            "widgets/src/parts.ts",
            "import '../../a.js'; import './skin.module.css.js'; import './real.module.css.js'; import 'paint';",
        ),
        ("widgets/src/skin.module.css", ".hidden {}"),
        ("widgets/src/real.module.css", ".other {}"),
        (
            "widgets/src/real.module.css.ts",
            "export const real = true;",
        ),
        ("widgets/src/shared.ts", "export {};"),
        (
            "alt/tsconfig.json",
            r#"{"compilerOptions":{"rootDir":".","outDir":"../widgets/built"}}"#,
        ),
        ("alt/tsconfig.test.json", tests),
        ("alt/shared.ts", "import '../unknown.js';"),
        ("widgets/src/fine.mts", "export {};"),
        ("widgets/src/sub/copy.ts", "export {};"),
        (
            "other/tsconfig.json",
            r#"{"compilerOptions":{"outDir":"../widgets/built/sub","typeRoots":["./types"]},"include":["src"]}"#,
        ),
        ("other/src/copy.ts", "import type { Hue } from 'dye';"),
        ("other/types/dye/index.ts", "export type Hue = string;"),
        (
            "a.ts",
            "import '@sample/widgets/parts'; import './widgets/built/parts.js'; import './widgets/built/fine.mjs'; import 'paint/tools'; import type { Pen } from 'ink';",
        ),
        ("alias.ts", "import 'leaf';"),
        ("leaf.ts", "import './alias.js';"),
        (
            "unknown.ts",
            "import './widgets/built/shared.js'; import '@sample/widgets/private'; import 'ink'; import 'redirect';
             import './widgets/built/sub/copy.js'; import './widgets/built/fine.js'; import 'tint'; import 'wash'; import 'stain';",
        ),
        (
            "nested/tsconfig.json",
            r#"{"compilerOptions":{"paths":{"paint":["./missing.ts"]}}}"#,
        ),
        ("nested/tsconfig.test.json", tests),
        ("nested/ambiguous.ts", "import 'paint';"),
    ] {
        let file = repo.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }
    git(repo, &["add", "."]);
    git(repo, &["commit", "-qm", "workspace outputs"]);
    let head = git(repo, &["rev-parse", "HEAD"]);
    (dir, head)
}

#[test]
fn workspace_outputs_close_a_cycle_and_external_declarations_cannot_hide_local_edges() {
    let (dir, head) = output_fixture();
    let output = run_batch(
        dir.path(),
        &head,
        "tsconfig.json",
        json!([
            {"id":"links","query":{"v":1,"steps":[["files","**/*.ts"],["links"]]}},
            {"id":"cycles","query":{"v":1,"steps":[["files","**/*.ts"],["cycles",{"details":true}]]}}
        ]),
    );
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let reply: Value = serde_json::from_slice(&output.stdout).unwrap();
    let links = &reply["results"][0];
    let items = links["items"].as_array().unwrap();
    let link = |name: &str| {
        items
            .iter()
            .find(|item| item["name"] == name)
            .unwrap_or_else(|| panic!("missing {name}: {links}"))
    };
    for (name, target, route) in [
        (
            "@sample/widgets/parts",
            "widgets/src/parts.ts",
            "exports/outDir",
        ),
        ("./widgets/built/parts.js", "widgets/src/parts.ts", "outDir"),
        ("./widgets/built/fine.mjs", "widgets/src/fine.mts", "outDir"),
        (
            "./skin.module.css.js",
            "widgets/src/skin.module.css",
            "css-wrapper",
        ),
    ] {
        let item = link(name);
        assert_eq!(item["certainty"], "inferred", "{item}");
        assert_eq!(item["attrs"]["inferredFrom"], route);
        assert_eq!(item["attrs"]["target"], target);
    }
    assert_eq!(
        link("./real.module.css.js")["attrs"]["target"],
        "widgets/src/real.module.css.ts"
    );
    assert_eq!(link("leaf")["attrs"]["target"], "leaf.ts");
    for name in ["paint/tools", "paint", "ink"] {
        let item = link(name);
        assert_eq!(item["attrs"]["external"], true);
        assert!(item["attrs"]["target"].is_null());
    }
    let gaps = links["limits"].as_array().unwrap();
    assert_eq!(gaps.len(), 11, "{gaps:?}");
    assert_eq!(import_gap(links, "dye")["reason"], "unknown");
    for name in [
        "./widgets/built/shared.js",
        "./widgets/built/sub/copy.js",
        "./widgets/built/fine.js",
        "tint",
        "wash",
        "stain",
        "@sample/widgets/private",
        "redirect",
    ] {
        assert_eq!(import_gap(links, name)["location"]["file"], "unknown.ts");
    }
    assert_eq!(import_gap(links, "ink")["typeOnly"], false);
    assert_eq!(
        import_gap(links, "paint")["location"]["file"],
        "nested/ambiguous.ts"
    );
    assert_eq!(import_gap(links, "paint")["reason"], "unknown");
    let cycles = reply["results"][1]["items"].as_array().unwrap();
    assert_eq!(cycles.len(), 2, "{cycles:?}");
    let cycle = cycles
        .iter()
        .find(|item| item["attrs"]["members"] == json!(["a.ts", "widgets/src/parts.ts"]))
        .unwrap();
    assert_eq!(cycle["certainty"], "inferred");
    let sites = &cycle["attrs"]["hops"][0]["sites"];
    assert_eq!(sites[0]["inferredFrom"], "exports/outDir");
    assert_eq!(sites[1]["inferredFrom"], "outDir");
    assert!(cycles.iter().any(
        |item| item["attrs"]["members"] == json!(["alias.ts", "leaf.ts"])
            && item["certainty"] == "resolved"
    ));
}
