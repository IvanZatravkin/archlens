use std::collections::BTreeMap;

use super::candidates::candidate_files;
use super::workspace::{Listed, PNPM_WORKSPACE, discover_workspace_membership};

/// Expected members from arch-engine's `globRegex` on the same patterns and directories.
#[test]
fn workspace_patterns_pick_the_members_arch_engine_picks() {
    let dirs = ["[id]", "i", "a", "b", "b-x", "a/x", "ab/c", "c"];
    let members = |pattern: &str| {
        let root = format!(r#"{{"workspaces":["{pattern}"]}}"#);
        let mut files = BTreeMap::from([("package.json".to_owned(), root)]);
        for dir in dirs {
            let manifest = format!(r#"{{"name":"{dir}"}}"#);
            files.insert(format!("packages/{dir}/package.json"), manifest);
        }
        let found = discover_workspace_membership(&Listed {
            files: &files,
            links: &BTreeMap::new(),
            uncaptured: &[],
        })
        .members;
        let mut names: Vec<String> = found.into_keys().collect();
        names.sort();
        names
    };
    assert_eq!(members("packages/[id]"), ["[id]"]);
    assert_eq!(members("packages/a**"), ["a", "a/x", "ab/c"]);
    assert_eq!(members("packages/{a,c}"), ["a", "c"]);
    // the first `}` closes the choices, so this matches none of them
    assert!(members("packages/{a,b{,-x}}").is_empty());
    // thrown on by arch-engine: no member at all
    assert!(members("packages/{a,b").is_empty());
    assert!(members("packages/{*,c}").is_empty());
    let files = BTreeMap::from([
        (
            PNPM_WORKSPACE.to_owned(),
            r#"packages: [! "packages/*"]"#.to_owned(),
        ),
        (
            "packages/a/package.json".to_owned(),
            r#"{"name":"a"}"#.to_owned(),
        ),
    ]);
    let found = discover_workspace_membership(&Listed {
        files: &files,
        links: &BTreeMap::new(),
        uncaptured: &[],
    });
    assert!(found.members.contains_key("a"), "a bare `!`");
    // one entry arch-engine refuses takes the good ones with it
    for bad in ["1", "null", "\"\"", "\"!  \"", "\"${x}\""] {
        let root = format!(r#"{{"workspaces":["packages/*",{bad}]}}"#);
        let member = r#"{"name":"a"}"#.to_owned();
        let files = BTreeMap::from([
            ("package.json".to_owned(), root),
            ("packages/a/package.json".to_owned(), member),
        ]);
        let found = discover_workspace_membership(&Listed {
            files: &files,
            links: &BTreeMap::new(),
            uncaptured: &[],
        });
        assert!(found.members.is_empty(), "{bad}");
    }
}

#[test]
fn candidate_files_matches_mixed_case_js_extensions() {
    // Matches arch-engine ts7-resolution-targets.js: `/\.[cm]?js$/iu` and `/\.jsx$/iu`.
    for cand in ["/capture/a.ts", "/capture/a.tsx", "/capture/a.d.ts"] {
        assert!(
            candidate_files("/capture/a.Js").iter().any(|c| c == cand),
            "{cand}"
        );
        assert!(
            candidate_files("/capture/a.jSx").iter().any(|c| c == cand),
            "{cand}"
        );
    }
    assert!(
        candidate_files("/capture/a.MJS")
            .iter()
            .any(|c| c == "/capture/a.Mts")
    );
    assert!(
        candidate_files("/capture/a.CJS")
            .iter()
            .any(|c| c == "/capture/a.Cts")
    );
}
