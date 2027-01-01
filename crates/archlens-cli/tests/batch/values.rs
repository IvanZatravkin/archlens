use super::{assert_matches_single, batch, fs, git, json, tempdir};

mod exports;
mod spreads;

#[test]
fn typed_exports_and_literal_slots_join_by_declaration_despite_aliases_and_gaps() {
    let repo = tempdir().unwrap();
    let dir = repo.path();
    git(dir, &["init", "-q"]);
    for (file, source) in [
        ("tsconfig.json", "{}"),
        ("types.ts", "export interface Check { id: string }"),
        (
            "rules.ts",
            r#"import type { Check as C } from './types';
const local: C = { id: 'one' };
export { local as first };
export const absent = { id: 'two' } satisfies C;
export const structural = { id: 'three' };
export const helper = 42;
export const unreadable: Missing = 0;
export type { C };"#,
        ),
        ("barrel.ts", "export { first as renamed } from './rules';"),
        (
            "registry.ts",
            r#"import { renamed } from './barrel';
import { structural, helper } from './rules';
import type { absent } from './rules';
const first = { id: 'extra' };
const checks = Object.freeze([renamed,
    ...others, (renamed), first, absent] as const);
const table: Record<string, unknown> = { structural, h: helper };
const dynamic = { before: renamed, [key]: helper, after: renamed };"#,
        ),
    ] {
        fs::write(dir.join(file), source).unwrap();
    }
    git(dir, &["add", "."]);
    git(dir, &["commit", "-qm", "value identities"]);
    let exports = json!([["files","rules.ts"],["valueExports",{"file":"types.ts","name":"Check"}]]);
    let list = |name: &str| json!([["files", "registry.ts"], ["listEntries", name]]);
    let reply = batch(
        dir,
        "HEAD",
        json!([
            {"id":"exports","query": exports},
            {"id":"list","query": list("checks")},
            {"id":"object","query": list("table")},
            {"id":"computed","query": list("dynamic")},
            {"id":"missing","query": list("missing")},
            {"id":"links","query": [["files","rules.ts"],["links"]]}
        ]),
    );
    assert_eq!(reply["plan"], "values");
    let answers = &reply["results"];
    assert_matches_single(dir, "HEAD", &answers[0], &exports);
    let values = answers[0]["items"].as_array().unwrap();
    let attrs = |name: &str| &values.iter().find(|v| v["name"] == name).unwrap()["attrs"];
    assert_eq!(values.len(), 5);
    for (name, expected) in [
        ("first", "annotation"),
        ("absent", "satisfies"),
        ("structural", "inferred"),
        ("helper", "other"),
        ("unreadable", "unknown"),
    ] {
        assert_eq!(attrs(name)["match"], expected, "{name}");
    }
    assert_eq!(answers[0]["limits"][0]["location"]["line"], 7);
    assert_eq!(attrs("first")["declaration"]["line"], 2);
    let first = attrs("first")["identity"].as_str().unwrap();
    let slots = &answers[1]["items"];
    assert_eq!(answers[1]["counts"], json!([1, 5]));
    assert_eq!(slots[0]["attrs"]["identity"], first);
    assert_eq!(slots[2]["attrs"]["identity"], first);
    assert_eq!(slots[2]["attrs"]["index"], 2);
    assert_eq!(slots[2]["location"]["line"], 6);
    assert_eq!(slots[3]["attrs"]["declaration"]["file"], "registry.ts");
    assert_ne!(slots[3]["attrs"]["identity"], first);
    assert!(slots[1]["attrs"]["identity"].is_null());
    assert!(slots[4]["attrs"]["identity"].is_null());
    assert_eq!(answers[1]["limits"].as_array().unwrap().len(), 2);
    let table = &answers[2]["items"];
    assert_eq!(answers[2]["limits"], json!([]));
    assert_eq!(
        table[0]["attrs"]["identity"],
        attrs("structural")["identity"]
    );
    assert_eq!(table[1]["attrs"]["key"], "h");
    assert_eq!(table[1]["attrs"]["identity"], attrs("helper")["identity"]);
    assert_eq!(answers[3]["limits"].as_array().unwrap().len(), 2);
    assert_eq!(answers[3]["items"][2]["attrs"]["identity"], first);
    assert_eq!(answers[4]["limits"][0]["kind"], "list-entry");
    assert_eq!(answers[5]["limits"], json!([]));
}

#[test]
fn namespace_entries_keep_known_exports_and_locate_uncertain_members_and_stars() {
    let repo = tempdir().unwrap();
    let dir = repo.path();
    git(dir, &["init", "-q"]);
    fs::create_dir(dir.join("rules")).unwrap();
    fs::create_dir(dir.join("shared")).unwrap();
    for (file, source) in [
        ("tsconfig.json", "{}"),
        ("types.ts", "export interface Check { id: string }"),
        ("rules/index.ts", "export * from '../shared/barrel';"),
        (
            "shared/barrel.ts",
            r#"export const jump = { id: 'jump' };
export * from '../rules/index';
export * from './missing';
export type * from './erased';"#,
        ),
        ("shared/erased.ts", "export * from './missingTypes';"),
        (
            "registry.ts",
            r#"import * as rules from './rules/index';
const fake = {} as typeof rules;
declare const maybe: typeof rules | undefined;
class Rule { check = { id: 'instance' }; }
const a = new Rule(), b = new Rule();
const checks = [rules.jump, fake.jump, maybe?.jump, rules?.jump, a.check, b.check];"#,
        ),
    ] {
        fs::write(dir.join(file), source).unwrap();
    }
    git(dir, &["add", "."]);
    git(dir, &["commit", "-qm", "namespace and star exports"]);
    let reply = batch(
        dir,
        "HEAD",
        json!([
            {"id":"exports","query":[["files","rules/index.ts"],["valueExports",{"file":"types.ts","name":"Check"}]]},
            {"id":"entries","query":[["files","registry.ts"],["listEntries","checks"]]}
        ]),
    );
    let exports = &reply["results"][0];
    let jump = &exports["items"][0];
    assert_eq!(jump["name"], "jump");
    assert_eq!(jump["attrs"]["match"], "inferred");
    assert_eq!(exports["limits"].as_array().unwrap().len(), 1);
    let gap = &exports["limits"][0];
    assert_eq!(gap["kind"], "value-export");
    assert_eq!(gap["location"]["file"], "shared/barrel.ts");
    assert_eq!(gap["location"]["line"], 3);

    let entries = &reply["results"][1];
    let slots = entries["items"].as_array().unwrap();
    assert_eq!(slots.len(), 6);
    let identity = jump["attrs"]["identity"].as_str().unwrap();
    assert_eq!(slots[0]["attrs"]["identity"], identity);
    let gaps = entries["limits"].as_array().unwrap();
    assert_eq!(gaps.len(), 5);
    for (slot, gap) in slots[1..].iter().zip(gaps) {
        assert!(slot["attrs"]["identity"].is_null(), "{slot}");
        assert_eq!(gap["kind"], "list-entry");
        assert_eq!(gap["location"], slot["location"]);
    }
}

#[test]
fn rust_module_batch_matches_single_and_exposes_registration_violations() {
    use std::collections::HashSet;

    let repo = tempdir().unwrap();
    let dir = repo.path();
    git(dir, &["init", "-q"]);
    for (file, source) in [
        (
            "src/mod.rs",
            "mod alpha;\n#[path = \"renamed.rs\"] mod renamed;",
        ),
        ("src/alpha.rs", ""),
        ("src/renamed.rs", ""),
        (
            "bad/mod.rs",
            "#[path = \"alpha.rs\"] mod first;\n#[path = \"alpha.rs\"] mod repeat;\n#[path = \"ghost.rs\"] mod extra;",
        ),
        ("bad/alpha.rs", ""),
        ("bad/beta.rs", ""),
    ] {
        let path = dir.join(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, source).unwrap();
    }
    git(dir, &["add", "."]);
    git(dir, &["commit", "-qm", "rust module fixtures"]);
    let valid = json!([["files", "src/mod.rs"], ["listEntries", {"rust":"mod"}]]);
    let source_files = json!([["repositoryFiles", "src/*.rs"]]);
    let repeated = json!([["files", "bad/mod.rs"], ["listEntries", {"rust":"mod"}]]);
    let bad_files = json!([["repositoryFiles", "bad/*.rs"]]);
    let reply = batch(
        dir,
        "HEAD",
        json!([
            {"id":"valid","query":valid},
            {"id":"valid-files","query":source_files},
            {"id":"repeated","query":repeated},
            {"id":"bad-files","query":bad_files}
        ]),
    );
    assert_eq!(reply["plan"], "values");
    let answers = reply["results"].as_array().unwrap();
    for (answer, query) in answers
        .iter()
        .zip([&valid, &source_files, &repeated, &bad_files])
    {
        assert_matches_single(dir, "HEAD", answer, query);
    }

    let valid_items = answers[0]["items"].as_array().unwrap();
    assert_eq!(answers[0]["counts"], json!([1, 2]));
    assert_eq!(answers[0]["limits"], json!([]));
    assert_eq!(answers[0]["unmeasured"], json!([]));
    assert_eq!(valid_items[0]["name"], "alpha");
    assert!(valid_items[0]["attrs"].get("identity").is_none());
    assert!(valid_items[0]["attrs"]["key"].is_null());
    assert_eq!(valid_items[1]["attrs"]["key"], "renamed.rs");
    assert_eq!(valid_items[0]["attrs"]["index"], 0);
    assert_eq!(valid_items[1]["attrs"]["index"], 1);
    let inventory = |answer: &super::Value, registry: &str| {
        answer["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["location"]["file"].as_str().unwrap().to_owned())
            .filter(|path| path != registry)
            .collect::<HashSet<_>>()
    };
    assert_eq!(
        inventory(&answers[1], "src/mod.rs"),
        HashSet::from(["src/alpha.rs".into(), "src/renamed.rs".into()])
    );

    let declarations = answers[2]["items"].as_array().unwrap();
    assert_eq!(declarations.len(), 3);
    assert_eq!(declarations[0]["attrs"]["key"], "alpha.rs");
    assert_eq!(declarations[1]["attrs"]["key"], "alpha.rs");
    assert_eq!(declarations[2]["attrs"]["key"], "ghost.rs");
    assert_ne!(declarations[0]["id"], declarations[1]["id"]);
    let homes = inventory(&answers[3], "bad/mod.rs");
    let mut seen = HashSet::new();
    let mut duplicates = HashSet::new();
    let mut extras = HashSet::new();
    for (index, item) in declarations.iter().enumerate() {
        assert_eq!(item["attrs"]["index"], index);
        let key = item["attrs"]["key"].as_str().unwrap();
        let path = format!("bad/{key}");
        if !seen.insert(path.clone()) {
            duplicates.insert(path);
        } else if !homes.contains(&path) {
            extras.insert(path);
        }
    }
    let missing: HashSet<String> = homes.difference(&seen).cloned().collect();
    assert_eq!(duplicates, HashSet::from(["bad/alpha.rs".into()]));
    assert_eq!(extras, HashSet::from(["bad/ghost.rs".into()]));
    assert_eq!(missing, HashSet::from(["bad/beta.rs".into()]));
}

#[test]
fn rooted_module_lists_ignore_use_resolution_only_for_the_syntax_query() {
    let repo = tempdir().unwrap();
    let dir = repo.path();
    git(dir, &["init", "-q"]);
    let file = "src/feature/mod.rs";
    fs::create_dir_all(dir.join("src/feature")).unwrap();
    fs::write(dir.join("src/lib.rs"), "mod feature;").unwrap();
    fs::write(dir.join(file), "mod alpha;\npub use self::missing::Item;").unwrap();
    fs::write(dir.join("src/feature/alpha.rs"), "").unwrap();
    git(dir, &["add", "."]);
    git(dir, &["commit", "-qm", "rooted registry"]);

    let query = json!([["files",file],["listEntries",{"rust":"mod"}]]);
    let list = json!({"id":"list","query":query});
    let narrow = batch(dir, "HEAD", json!([list]));
    assert_eq!(narrow["plan"], "values");
    let row = &narrow["results"][0];
    assert_eq!(row["counts"], json!([1, 1]));
    assert_eq!(row["items"][0]["name"], "alpha");
    assert_eq!(row["limits"], json!([]));
    assert_matches_single(dir, "HEAD", row, &query);

    let graph = json!({"id":"graph","query":[["files",file]]});
    let full = batch(dir, "HEAD", json!([list, graph]));
    assert_eq!(full["plan"], "full");
    assert_eq!(full["results"][0], *row);
    let limits = full["results"][1]["limits"].as_array().unwrap();
    assert!(
        limits
            .iter()
            .any(|gap| gap["kind"] == "unresolved-use" && gap["location"]["file"] == file)
    );
}

#[test]
fn rust_module_gaps_stay_located_and_mixed_batches_use_full_collection() {
    let repo = tempdir().unwrap();
    let dir = repo.path();
    git(dir, &["init", "-q"]);
    for (file, source) in [
        (
            "uncertain.rs",
            r##"mod certain;
#[cfg(feature = "maybe")] mod conditional;
#[cfg_attr(feature = "redirect", path = "maybe.rs")] mod redirected;
#[path = MODULE_PATH] mod computed;
generated_modules! { mod generated; }
more_modules!();
#[path = r#"a"# + r#"b"#] mod joined;
#[path = r#"a\b.rs"#] mod backslash;
mod r#type;
#[path = r#"plain.rs"#] mod alias;"##,
        ),
        (
            "file-cfg.rs",
            "#![cfg(feature = \"whole_file\")]\nmod hidden;",
        ),
        ("broken.rs", "mod kept;\nmod invalid( ;"),
        ("strict.rs", "mod first;\nmod second;"),
        ("tsconfig.json", "{}"),
        ("registry.ts", "const checks = ['one', 'two'];"),
    ] {
        fs::write(dir.join(file), source).unwrap();
    }
    git(dir, &["add", "."]);
    git(dir, &["commit", "-qm", "rust uncertainty fixtures"]);
    fs::write(dir.join("late.rs"), "mod uncaptured;").unwrap();
    let uncertain = json!([["files", "uncertain.rs"], ["listEntries", {"rust":"mod"}]]);
    let file_cfg = json!([["files", "file-cfg.rs"], ["listEntries", {"rust":"mod"}]]);
    let broken = json!([["files", "broken.rs"], ["listEntries", {"rust":"mod"}]]);
    let missing = json!([["files", "late.rs"], ["listEntries", {"rust":"mod"}]]);
    let typescript = json!([["files", "registry.ts"], ["listEntries", "checks"]]);
    let limited = json!([["files", "strict.rs"], ["listEntries", {"rust":"mod"}], ["limit", 1]]);
    let reply = batch(
        dir,
        "HEAD",
        json!([
            {"id":"uncertain","query":uncertain},
            {"id":"file-cfg","query":file_cfg},
            {"id":"broken","query":broken},
            {"id":"missing","query":missing},
            {"id":"typescript","query":typescript}
        ]),
    );
    assert_eq!(reply["plan"], "full");
    let answers = reply["results"].as_array().unwrap();
    let uncertain_items = answers[0]["items"].as_array().unwrap();
    assert_eq!(uncertain_items.len(), 3);
    assert_eq!(uncertain_items[0]["name"], "certain");
    assert_eq!(uncertain_items[1]["name"], "type");
    assert_eq!(uncertain_items[2]["attrs"]["key"], "plain.rs");
    let gaps = answers[0]["limits"].as_array().unwrap();
    for line in 2..=8 {
        assert!(
            gaps.iter().any(|gap| gap["kind"] == "list-entry"
                && gap["location"]["file"] == "uncertain.rs"
                && gap["location"]["line"] == line
                && gap["location"]["column"].as_u64().unwrap_or(0) > 0),
            "line {line}"
        );
    }
    assert!(answers[1]["items"].as_array().unwrap().is_empty());
    assert!(answers[1]["limits"].as_array().unwrap().iter().any(|gap| {
        gap["kind"] == "list-entry"
            && gap["detail"]
                .as_str()
                .is_some_and(|detail| detail.starts_with("file-cfg.rs:1:1: file-level cfg"))
    }));
    assert!(
        answers[2]["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["name"] == "kept")
    );
    assert!(!answers[2]["limits"].as_array().unwrap().is_empty());
    assert!(answers[3]["items"].as_array().unwrap().is_empty());
    assert!(
        !answers[3]["limits"].as_array().unwrap().is_empty()
            || !answers[3]["unmeasured"].as_array().unwrap().is_empty()
    );
    assert_eq!(answers[4]["items"].as_array().unwrap().len(), 2);

    let sibling = batch(
        dir,
        "HEAD",
        json!([
            {"id":"limited","query":limited},
            {"id":"graph","query":[["files","strict.rs"]]}
        ]),
    );
    let rows = &sibling["results"];
    assert_eq!(rows[0]["counts"], json!([1, 2, 1]));
    assert_eq!(rows[0]["items"][0]["name"], "first");
    assert_eq!(rows[1]["counts"], json!([0]));
    assert!(!rows[1]["limits"].as_array().unwrap().is_empty());
}

#[test]
fn rust_module_selector_rejects_unknown_forms_and_fields() {
    for selector in [json!({"rust":"enum"}), json!({"rust":"mod","extra":true})] {
        let query = json!([["files", "mod.rs"], ["listEntries", selector]]);
        let error = archlens_query::batch_collection(&[], &query).unwrap_err();
        assert_eq!(error.code, "invalid-step");
        assert!(error.message.contains("listEntries"));
    }
}
