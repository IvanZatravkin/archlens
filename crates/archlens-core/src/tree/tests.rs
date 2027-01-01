use super::*;
use serde_json::json;

#[test]
fn every_family_has_a_typed_place() {
    for family in FAMILIES {
        assert!(rows_of(family.f, false).is_some(), "{}", family.f);
    }
}

#[test]
fn folder_of_handles_root_and_escape_attempts() {
    assert_eq!(folder_of(Some("src/core/diff.ts")), "src/core");
    assert_eq!(folder_of(Some("README.md")), "");
    assert_eq!(folder_of(Some("../escape/a.ts")), "");
    assert_eq!(folder_of(None), "");
}

#[test]
fn composing_records_restores_the_exact_json() {
    let doc = json!({
        "schemaVersion": 3,
        "title": "test",
        "inventoryComplete": true,
        "note": "n",
        "artifacts": [{"path": "docs/a.md", "category": "markdown", "status": "added"}],
        "review": {
            "nodes": [{"id": "src/a.ts#file", "file": "src/a.ts"}],
            "edges": [{"id": "e1", "source": "src/a.ts#file", "target": "src/b.ts#file"}],
            "files": [{"path": "src/a.ts"}],
            "findings": [],
            "unknowns": {"base": [], "head": [{"file": "src/a.ts", "line": 1}]},
            "sources": {"base": {"src/a.ts": "const x = 1;"}, "head": {"src/a.ts": "const x = 2;"}},
            "base": {"inventory": ["src/a.ts"], "diagnostics": ["d0"]},
            "head": {"inventory": ["src/a.ts"], "diagnostics": []}
        }
    });
    // The records hold the items of `doc`, the report data its containers emptied.
    let mut repository = doc.clone();
    let review = &mut repository["review"];
    for container in ["nodes", "edges", "files"] {
        review[container] = json!([]);
    }
    review["unknowns"]["head"] = json!([]);
    review["sources"] = json!({"base": {}, "head": {}});
    for side in ["base", "head"] {
        review[side] = json!({"inventory": [], "diagnostics": []});
    }
    repository["artifacts"] = json!([]);
    let mut composer = ReviewComposer::new(repository);
    for (f, s, k, i, v) in [
        ("node", None, None, 0, &doc["review"]["nodes"][0]),
        ("edge", None, None, 0, &doc["review"]["edges"][0]),
        ("fileDelta", None, None, 0, &doc["review"]["files"][0]),
        (
            "unknown",
            Some("head"),
            None,
            0,
            &doc["review"]["unknowns"]["head"][0],
        ),
        (
            "source",
            Some("base"),
            Some("src/a.ts"),
            0,
            &doc["review"]["sources"]["base"]["src/a.ts"],
        ),
        (
            "source",
            Some("head"),
            Some("src/a.ts"),
            0,
            &doc["review"]["sources"]["head"]["src/a.ts"],
        ),
        (
            "inventory",
            Some("base"),
            None,
            0,
            &doc["review"]["base"]["inventory"][0],
        ),
        (
            "inventory",
            Some("head"),
            None,
            0,
            &doc["review"]["head"]["inventory"][0],
        ),
        (
            "diagnostic",
            Some("base"),
            None,
            0,
            &doc["review"]["base"]["diagnostics"][0],
        ),
        ("artifact", None, None, 0, &doc["artifacts"][0]),
    ] {
        composer
            .add(StoredRecord {
                f: f.to_string(),
                s: s.map(str::to_string),
                k: k.map(str::to_string),
                i,
                v: v.clone(),
            })
            .unwrap();
    }
    let restored = composer.finish_value().unwrap();
    assert_eq!(restored, doc);
}
