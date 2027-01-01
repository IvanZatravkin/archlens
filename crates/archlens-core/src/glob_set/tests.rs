//! `cases.json` (written by hand) and `random.json` (seeded random pieces of the syntax: mostly
//! lists that select some paths and not others) hold, per list of patterns, the indexes of the paths
//! that `globSet` of `dist/core/util.js` selects (minimatch 10.2.6 under Node), or `null` where it
//! throws.

use serde_json::Value;

use super::braces::TOO_COMPLEX;
use super::*;

#[test]
fn selections_are_minimatch_s_own() {
    assert_selections(include_str!("cases.json"), &[]);
}

#[test]
fn random_lists_select_as_minimatch_does() {
    assert_selections(include_str!("random.json"), BEYOND_U_FFFF_IN_A_CLASS);
}

/// The random lists with a character beyond U+FFFF inside `[…]`, which Rust refuses and TypeScript
/// accepts: the list, and what `GlobSet::new` answers.
const BEYOND_U_FFFF_IN_A_CLASS: &[(&[&str], &str)] = &[
    (
        &[
            r"[![:alnum:]][[:cntrl:]]",
            r"[^a]{[![:upper:]]\[é,[a😀[[:word:]],[]a]}",
        ],
        r"Path pattern [^a]{[![:upper:]]\[é,[a😀[[:word:]],[]a]}: a character beyond U+FFFF inside […] is not supported",
    ),
    (
        &[r")", r"*[![:space:]]/**", r"*/![a@(.|1😀é|*{[a-z]})"],
        r"Path pattern */![a@(.|1😀é|*{[a-z]}): a character beyond U+FFFF inside […] is not supported",
    ),
    (
        &[r"./{[[:xdigit:]]{([![:graph:]],+|}[[:ascii:]]}[a/[a😀[[:alnum:]]/[![:alpha:]]"],
        r"Path pattern ./{[[:xdigit:]]{([![:graph:]],+|}[[:ascii:]]}[a/[a😀[[:alnum:]]/[![:alpha:]]: a character beyond U+FFFF inside […] is not supported",
    ),
];

/// A range out of order is dropped from the class, and a character beyond U+FFFF with it: TypeScript
/// still selects paths by that character.
#[test]
fn a_character_beyond_u_ffff_in_a_dropped_range_is_refused() {
    assert_selections(
        r#"{"paths":["😀x","ax","a","😀"],"cases":[[["[😀-a]*"],[0,3]],[["[a😀-b]*"],[0,1,2,3]]]}"#,
        &[
            (
                &["[😀-a]*"],
                "Path pattern [😀-a]*: a character beyond U+FFFF inside […] is not supported",
            ),
            (
                &["[a😀-b]*"],
                "Path pattern [a😀-b]*: a character beyond U+FFFF inside […] is not supported",
            ),
        ],
    );
}

/// A class that can match nothing consumes the characters after it, which are then in no class.
/// The answers are those of `globSet` of `dist/core/util.js` for these paths.
#[test]
fn a_character_beyond_u_ffff_behind_a_class_that_matches_nothing_is_accepted() {
    assert_selections(
        r#"{"paths":["a","za","😀a","z-a😀a","+([z-a]😀)a","+(z)a","$a","b","😀c"],
            "cases":[[["+([z-a]😀){a..c}"],[]],[["*a","+([z-a]😀){a..c}"],[0,1,2,3,4,5,6]]]}"#,
        &[],
    );
}

/// `refused` names the lists that Rust refuses where TypeScript selects. Each must still be refused,
/// with that message.
fn assert_selections(recorded: &str, refused: &[(&[&str], &str)]) {
    let data: Value = serde_json::from_str(recorded).unwrap();
    let strings = |v: &Value| -> Vec<String> { serde_json::from_value(v.clone()).unwrap() };
    let paths = strings(&data["paths"]);
    let mut differences = Vec::new();
    let mut met = 0;
    for case in data["cases"].as_array().unwrap() {
        let patterns = strings(&case[0]);
        if let Some((_, message)) = refused.iter().find(|(list, _)| patterns == *list) {
            met += 1;
            match GlobSet::new(&patterns) {
                Err(refusal) if refusal.to_string() == *message => {}
                Err(refusal) => differences.push(format!("{patterns:?}: refused as {refusal}")),
                Ok(_) => differences.push(format!("{patterns:?}: listed, but no longer refused")),
            }
            continue;
        }
        let expected: Option<Vec<usize>> = serde_json::from_value(case[1].clone()).unwrap();
        let actual = GlobSet::new(&patterns).ok().map(|set| {
            (0..paths.len())
                .filter(|&i| set.matches(&paths[i]))
                .collect::<Vec<_>>()
        });
        if actual != expected {
            differences.push(format!("{patterns:?}: {actual:?}, expected {expected:?}"));
        }
    }
    assert!(differences.is_empty(), "{}", differences.join("\n"));
    assert_eq!(
        met,
        refused.len(),
        "a listed list is not among the recorded ones"
    );
}

/// The sizes stay harmless should the limit not hold.
#[test]
fn a_pattern_that_grows_beyond_the_size_limit_is_refused_by_name() {
    let groups = |n: usize| "!(a)".repeat(n);
    assert!(GlobSet::new(&[groups(8)]).is_ok());
    // One group after another, and the same growth spread over brace expansions.
    for pattern in [groups(16), format!("{{1..200}}{}", groups(8))] {
        assert_eq!(
            GlobSet::new(std::slice::from_ref(&pattern))
                .unwrap_err()
                .to_string(),
            format!("Path pattern {pattern}: its !(…) groups expand to more than 10000 parts")
        );
    }
}

#[test]
fn an_overlong_entry_is_refused_by_name_as_written() {
    let pattern = format!("!{}", "a".repeat(4097));
    let refused = GlobSet::new(std::slice::from_ref(&pattern)).unwrap_err();
    assert_eq!(refused.pattern, pattern);
    assert_eq!(refused.reason, "it is longer than 4096 bytes");
}

/// `{a}`, closing braces that each cost one rewrite, and the comma that lets them expand.
fn rewritten(closing: usize) -> String {
    format!("{{a}}{},b}}", "}".repeat(closing))
}

fn nested(depth: usize) -> String {
    format!("{}a{}", "{x,".repeat(depth), "}".repeat(depth))
}

/// One step further and `globSet` of `dist/core/util.js` stops expanding and matches nothing.
#[test]
fn a_pattern_that_would_not_be_fully_expanded_is_refused() {
    for (full, path, beyond) in [
        (rewritten(999), "b", rewritten(1_000)),
        (nested(1_001), "a", nested(1_002)),
    ] {
        assert!(GlobSet::new(&[full]).unwrap().matches(path));
        let refused = GlobSet::new(std::slice::from_ref(&beyond)).unwrap_err();
        assert_eq!(refused.pattern, beyond);
        assert_eq!(refused.reason, TOO_COMPLEX);
    }
}

/// A sequence beyond the depth bound: deciding that it would expand must not list its values at every level.
#[test]
fn a_sequence_beyond_the_depth_bound_is_refused() {
    let pattern = format!("{}{{0..1999}},x{}", "{".repeat(1_002), "}".repeat(1_002));
    assert_eq!(GlobSet::new(&[pattern]).unwrap_err().reason, TOO_COMPLEX);
}

/// The deepest nesting an entry has room for.
#[test]
fn braces_nested_to_the_length_limit_are_refused_without_overflowing() {
    let pattern = format!("{}a,b{}", "{".repeat(2_046), "}".repeat(2_046));
    assert_eq!(pattern.len(), 4_095);
    assert_eq!(GlobSet::new(&[pattern]).unwrap_err().reason, TOO_COMPLEX);
}

/// Extglobs that may move into their parent nest without the depth limit of the others. Whether the
/// entry is accepted is not asked: the test fails by overflowing.
#[test]
fn extglobs_nested_to_the_length_limit_do_not_overflow() {
    let pattern = format!("{}a{}", "@(".repeat(1_365), ")".repeat(1_365));
    assert_eq!(pattern.len(), 4_096);
    let _ = GlobSet::new(&[pattern]);
}

#[derive(serde::Deserialize)]
struct Row {
    patterns: Vec<String>,
    path: String,
    /// What today's `globSet` answers.
    #[serde(rename = "match")]
    expected: bool,
}

/// The shader patterns of `scripts/rust-path-set-table.cjs`. Refusing one is not an answer.
#[test]
fn answers_as_glob_set_does() {
    let rows: Vec<Row> =
        serde_json::from_str(include_str!("../../testdata/path-set.json")).unwrap();
    let wrong: Vec<String> = rows
        .iter()
        .filter(|row| match GlobSet::new(&row.patterns) {
            Ok(set) => set.matches(&row.path) != row.expected,
            Err(_) => true,
        })
        .map(|row| format!("{:?} {:?}", row.patterns, row.path))
        .collect();
    assert!(wrong.is_empty(), "{wrong:#?}");
}
