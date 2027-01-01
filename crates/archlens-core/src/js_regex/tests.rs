use serde_json::Value;

use super::UserPattern;

/// What Node 24's `new RegExp(p)` refuses, or which of the subjects it finds a match in. The
/// reasons under `unsupported` are ours.
const RECORDED: &str = include_str!("cases.json");

#[test]
fn accepts_refuses_and_matches_as_javascript_does() {
    let recorded: Value = serde_json::from_str(RECORDED).unwrap();
    let subjects: Vec<&str> = recorded["subjects"]
        .as_array()
        .unwrap()
        .iter()
        .map(|subject| subject.as_str().unwrap())
        .collect();
    let cases = recorded["cases"].as_array().unwrap();
    assert!(!cases.is_empty());
    let mut wrong = Vec::new();
    for case in cases {
        let source = case["p"].as_str().unwrap();
        if let Some(reason) = case["unsupported"].as_str() {
            let answer = UserPattern::new(source).err();
            if answer.as_deref() != Some(reason) {
                wrong.push(format!("{source}: {answer:?}, not unsupported: {reason}"));
            }
            continue;
        }
        match (UserPattern::new(source), case["refused"].as_bool()) {
            (Err(_), Some(true)) => {}
            (Ok(pattern), None) => {
                let found: Vec<usize> = (0..subjects.len())
                    .filter(|&i| pattern.is_match(subjects[i]))
                    .collect();
                let expected: Vec<usize> = case["ok"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|index| index.as_u64().unwrap() as usize)
                    .collect();
                if found != expected {
                    wrong.push(format!("{source}: matches {found:?}, not {expected:?}"));
                }
            }
            (result, refused) => {
                wrong.push(format!("{source}: {:?}, Node {refused:?}", result.err()));
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn the_forms_that_regress_reads_differently_are_refused() {
    let surrogate = "escapes from \\uD800 to \\uDFFF are not supported: write the character itself";
    let braced = "\\u{…} is not supported: write the character itself";
    let flags = "inline flags such as (?i:…) are not supported";
    for (source, reason) in [
        (r"\uD834", surrogate),
        (r"\uDd1e", surrogate),
        (r"\uD834\uDD1E", surrogate),
        (r"[\uDBFF]", surrogate),
        (r"[^\ud800-\udfff]", surrogate),
        (r"\u{41}", braced),
        (r"[\u{3}]", braced),
        ("(?i:a)", flags),
        ("(?-i:a)", flags),
        ("a(?s:.)", flags),
        ("(?m:^b)", flags),
    ] {
        assert_eq!(
            UserPattern::new(source).err(),
            Some(reason.to_string()),
            "{source}"
        );
    }
    // Repeating an assertion is an error in JavaScript too. `regress` takes it after `\b` and `\B`
    // and refuses the rest itself.
    for source in [r"\b+", r"]\B*", r"\b{2}", r"\B{1,}"] {
        assert_eq!(
            UserPattern::new(source).err().as_deref(),
            Some("Nothing to repeat"),
            "{source}"
        );
    }
    for source in ["^*", "$+", "(?<=a)+"] {
        assert!(UserPattern::new(source).is_err(), "{source}");
    }
    // An escaped backslash starts no escape, and `(?i` in a class is not a group.
    for source in [
        r"\\u{41}", r"\\uD834", "[(?i]", r"\u0041", "(?=a)*", r"[\b+]", r"\b{,1}",
    ] {
        assert!(UserPattern::new(source).is_ok(), "{source}");
    }
}
