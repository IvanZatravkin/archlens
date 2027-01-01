use super::{batch, fs, git, json, tempdir};

fn spread_fixture() -> tempfile::TempDir {
    let repo = tempdir().unwrap();
    let dir = repo.path();
    git(dir, &["init", "-q"]);
    fs::write(dir.join("tsconfig.json"), "{}").unwrap();
    fs::write(
        dir.join("source.ts"),
        r#"export const one = 1, two = 2, three = 3;
export const first = Object.freeze([one, two] as const);
function create() { return {}; }
export const colors = {
    red: create(),
    "dark-blue": create(),
    green: create()
};"#,
    )
    .unwrap();
    fs::write(
        dir.join("registry.ts"),
        r#"import {one, two, three, first as pair, colors as palette} from './source';
const expected = [one, two, three];
const alias = pair;
const broken = [...pair,
    ...alias];
const nested = [...[...pair], three];
const table = { ...palette, ...{ green: one } };
const partial = { ...{[key]: two, known: three}, ...unknown(), end: one };
const cycle = [...cycle];
let changing = [two];
const unsafeList = [...cycle, ...changing, ...[missing], three];"#,
    )
    .unwrap();
    git(dir, &["add", "."]);
    git(dir, &["commit", "-qm", "spread evidence"]);
    repo
}

#[test]
fn literal_spreads_keep_original_bindings_occurrences_and_uncertain_slots() {
    let repo = spread_fixture();
    let questions = [
        "expected",
        "broken",
        "nested",
        "table",
        "partial",
        "unsafeList",
    ]
    .map(|name| {
        json!({
            "id":name,"query":[["files","registry.ts"],["listEntries",name]]
        })
    });
    let reply = batch(repo.path(), "HEAD", json!(questions));
    let answers = reply["results"].as_array().unwrap();
    let ids = |i: usize| {
        answers[i]["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["attrs"]["identity"].as_str().unwrap())
            .collect::<Vec<_>>()
    };
    let expected = ids(0);
    let broken = ids(1);
    assert_eq!(answers[1]["limits"], json!([]));
    assert_eq!(broken, [expected[0], expected[1], expected[0], expected[1]]);
    assert!(!broken.contains(&expected[2]));
    assert_eq!(ids(2), expected);
    let rows = &answers[1]["items"];
    assert_eq!(rows[2]["attrs"]["index"], 2);
    assert_eq!(rows[2]["location"]["line"], 5);
    assert_ne!(rows[0]["id"], rows[2]["id"]);
    for i in [0, 2] {
        let spread = &rows[i]["attrs"]["spreads"][0];
        assert_eq!(spread["name"], "first");
        assert_eq!(spread["declaration"]["file"], "source.ts");
        assert_eq!(spread["location"], rows[i]["location"]);
    }
    assert_eq!(
        answers[2]["items"][0]["attrs"]["spreads"][1]["name"],
        "first"
    );
    let table = &answers[3];
    let entries = table["items"].as_array().unwrap();
    let keys: Vec<_> = entries
        .iter()
        .map(|e| e["attrs"]["key"].as_str().unwrap())
        .collect();
    assert_eq!(keys, ["red", "dark-blue", "green", "green"]);
    for (i, entry) in entries[..3].iter().enumerate() {
        let attrs = &entry["attrs"];
        assert_eq!(attrs["spreads"][0]["name"], "colors");
        assert_eq!(attrs["entry"]["line"], i + 5);
        assert!(attrs["identity"].is_null());
    }
    assert_eq!(table["limits"].as_array().unwrap().len(), 3);
    assert!(
        table["limits"][2]["detail"]
            .as_str()
            .unwrap()
            .contains("overwritten")
    );
    assert_eq!(entries[3]["attrs"]["identity"], expected[0]);
    let partial = &answers[4];
    assert_eq!(partial["limits"].as_array().unwrap().len(), 3);
    assert_eq!(partial["items"][1]["attrs"]["key"], "known");
    assert_eq!(partial["items"][3]["attrs"]["identity"], expected[0]);
    let unresolved = &answers[5];
    assert_eq!(unresolved["limits"].as_array().unwrap().len(), 3);
    assert_eq!(unresolved["items"][3]["attrs"]["identity"], expected[2]);
}
