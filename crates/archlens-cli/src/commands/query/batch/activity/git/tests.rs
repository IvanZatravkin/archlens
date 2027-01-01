use super::*;

fn sha(ch: char) -> String {
    ch.to_string().repeat(40)
}

fn commit_header(id: &str, parents: &str, subject: &str) -> String {
    format!(
        "\x1e{id}\x00{parents}\x002026-01-01T00:00:00Z\x002026-01-01T00:00:00Z\x00{subject}\x00\n"
    )
}

fn raw_add(path: &str) -> String {
    format!(
        ":000000 100644 {} {} A\x00{path}\x00",
        "0".repeat(40),
        "a".repeat(40)
    )
}

fn raw_rename(old: &str, new: &str) -> String {
    format!(
        ":100644 100644 {} {} R100\x00{old}\x00{new}\x00",
        "a".repeat(40),
        "b".repeat(40)
    )
}

#[test]
fn direct_merge_keeps_separate_synthetic_parent_nodes() {
    let merge = sha('1');
    let first = sha('2');
    let second = sha('3');
    let outside = sha('4');
    let log = format!(
        "{}{}{}",
        commit_header(&merge, &format!("{first} {second} {outside}"), "merge"),
        commit_header(&first, "", "first"),
        commit_header(&second, "", "second"),
    );

    let parsed = parse_activity_log(log.as_bytes(), true, "").unwrap();
    assert_eq!(parsed.len(), 3);
    assert!(parsed[0].is_lineage_only());
    assert!(parsed[0].files.is_empty());
    assert_eq!(
        parsed[0].parents,
        [first.clone(), second.clone(), outside.clone()]
    );

    let mut seen_calls = Vec::new();
    let expanded = expand_direct_merges(parsed, |parent, target| {
        seen_calls.push((parent.to_owned(), target.to_owned()));
        if parent == first {
            parse_raw_diff_entries(raw_add("branch.rs").as_bytes(), "")
        } else {
            Ok(Vec::new())
        }
    })
    .unwrap();

    assert_eq!(
        seen_calls,
        [
            (first.clone(), merge.clone()),
            (second.clone(), merge.clone()),
        ]
    );
    let m1 = format!("{merge}:{first}");
    let m2 = format!("{merge}:{second}");
    let m3 = format!("{merge}:{outside}");
    assert_eq!(expanded[0].id, merge);
    assert!(expanded[0].is_lineage_only());
    assert!(expanded[0].files.is_empty());
    assert_eq!(expanded[0].parents, [m1.clone(), m2.clone(), m3.clone()]);

    assert_eq!(expanded[1].id, m1);
    assert!(expanded[1].is_lineage_only());
    assert_eq!(expanded[1].parents, [first]);
    assert_eq!(expanded[1].files.len(), 1);
    assert_eq!(expanded[1].files[0].new_path.as_deref(), Some("branch.rs"));
    assert_eq!(expanded[1].files[0].old_path, None);

    assert_eq!(expanded[2].id, m2);
    assert!(expanded[2].is_lineage_only());
    assert_eq!(expanded[2].parents, [second]);
    assert!(expanded[2].files.is_empty());

    assert_eq!(expanded[3].id, m3);
    assert!(expanded[3].is_lineage_only());
    assert_eq!(expanded[3].parents, [outside]);
    assert!(expanded[3].files.is_empty());
}

#[test]
fn direct_merge_rejects_diff_entries_and_duplicate_parents_stay_merge() {
    let merge = sha('1');
    let parent = sha('2');
    let with_diff = format!(
        "{}{}1\t0\tfile.rs\x00",
        commit_header(&merge, &format!("{parent} {parent}"), "merge"),
        raw_add("file.rs"),
    );
    assert!(parse_activity_log(with_diff.as_bytes(), true, "").is_err());

    let empty = commit_header(&merge, &format!("{parent} {parent}"), "merge");
    let parsed = parse_activity_log(empty.as_bytes(), true, "").unwrap();
    assert_eq!(parsed.len(), 1);
    assert!(parsed[0].is_lineage_only());
    assert_eq!(parsed[0].parents, [parent]);

    let landings = parse_activity_log(
        commit_header(&merge, &format!("{} {}", sha('2'), sha('3')), "merge").as_bytes(),
        false,
        "",
    )
    .unwrap();
    assert!(!landings[0].is_lineage_only());
    assert_eq!(landings[0].parents, [sha('2')]);
}

#[test]
fn subfolder_prefix_maps_both_sides_without_collisions_or_lost_moves() {
    let prefix = "sub/dir/";
    let raw = format!(
        "{}{}{}{}{}",
        raw_rename("sub/dir/old.ts", "sub/dir/new.ts"),
        raw_rename("other/old.ts", "sub/dir/in.ts"),
        raw_rename("sub/dir/out.ts", "other/new.ts"),
        raw_rename("a.ts", "sub/dir/a.ts"),
        raw_add("sub/dir2/sibling.ts"),
    );
    let deltas = parse_raw_diff_entries(raw.as_bytes(), prefix).unwrap();
    assert_eq!(deltas[0].old_path.as_deref(), Some("old.ts"));
    assert_eq!(deltas[0].new_path.as_deref(), Some("new.ts"));
    assert_eq!(deltas[1].old_path.as_deref(), Some("../other/old.ts"));
    assert_eq!(deltas[1].new_path.as_deref(), Some("in.ts"));
    assert_eq!(deltas[2].old_path.as_deref(), Some("out.ts"));
    assert_eq!(deltas[2].new_path.as_deref(), Some("../other/new.ts"));
    assert_eq!(deltas[3].old_path.as_deref(), Some("../a.ts"));
    assert_eq!(deltas[3].new_path.as_deref(), Some("a.ts"));
    assert_eq!(deltas[4].old_path, None);
    assert_eq!(
        deltas[4].new_path.as_deref(),
        Some("../sub/dir2/sibling.ts")
    );

    let id = sha('9');
    let log = format!(
        "{}{}0\t0\t\x00other/old.ts\x00sub/dir/in.ts\x00",
        commit_header(&id, "", "move into subfolder"),
        raw_rename("other/old.ts", "sub/dir/in.ts"),
    );
    let commits = parse_activity_log(log.as_bytes(), true, prefix).unwrap();
    assert_eq!(commits[0].files.len(), 1);
    assert_eq!(
        commits[0].files[0].old_path.as_deref(),
        Some("../other/old.ts")
    );
    assert_eq!(commits[0].files[0].new_path.as_deref(), Some("in.ts"));
    assert_eq!(commits[0].files[0].added, Some(0));
    assert_eq!(commits[0].files[0].deleted, Some(0));

    let root_deltas = parse_raw_diff_entries(raw_add("src/a.ts").as_bytes(), "").unwrap();
    assert_eq!(root_deltas[0].new_path.as_deref(), Some("src/a.ts"));
}

#[test]
fn landings_args_use_first_parent_and_parse_git_nul_merge_output() {
    let landing_args = activity_log_args(HistoryMode::Landings, "base..head");
    assert!(landing_args.contains(&"--first-parent"));
    assert!(landing_args.contains(&"--diff-merges=first-parent"));
    assert!(!landing_args.contains(&"--diff-merges=first"));

    let direct_args = activity_log_args(HistoryMode::Direct, "base..head");
    assert!(direct_args.contains(&"--no-diff-merges"));
    assert!(!direct_args.contains(&"--first-parent"));

    let merge = sha('1');
    let first = sha('2');
    let second = sha('3');
    let prev = sha('4');
    // Match Git's `--raw --numstat -z --format=...%x00` separator (`\x00\x00\n`) after subject.
    let log = format!(
        "\x1e{merge}\x00{first} {second}\x002026-01-02T00:00:00Z\x002026-01-02T00:00:00Z\x00merge landing\x00\x00\n\
        :100644 100644 {} {} R083\x00src/old.rs\x00src/new.rs\x00\
        :100644 100644 {} {} M\x00src/lib.rs\x00\
        :100644 100644 {} {} M\x00assets/icon.png\x00\
        7\t3\t\x00src/old.rs\x00src/new.rs\x00\
        2\t1\tsrc/lib.rs\x00\
        -\t-\tassets/icon.png\x00\
        \x1e{first}\x00{prev}\x002026-01-01T00:00:00Z\x002026-01-01T00:00:00Z\x00base change\x00\x00\n\
        :100644 100644 {} {} M\x00src/lib.rs\x00\
        1\t0\tsrc/lib.rs\x00",
        "a".repeat(40),
        "b".repeat(40),
        "c".repeat(40),
        "d".repeat(40),
        "e".repeat(40),
        "f".repeat(40),
        "0".repeat(40),
        "c".repeat(40),
    );
    let parsed = parse_activity_log(log.as_bytes(), false, "").unwrap();
    assert_eq!(parsed.len(), 2);
    assert!(!parsed[0].is_lineage_only());
    assert_eq!(parsed[0].parents, [first]);
    assert_eq!(parsed[0].files.len(), 3);
    assert_eq!(parsed[0].files[0].old_path.as_deref(), Some("src/old.rs"));
    assert_eq!(parsed[0].files[0].new_path.as_deref(), Some("src/new.rs"));
    assert_eq!(parsed[0].files[0].added, Some(7));
    assert_eq!(parsed[0].files[0].deleted, Some(3));
    assert!(!parsed[0].files[0].binary);
    assert_eq!(parsed[0].files[1].new_path.as_deref(), Some("src/lib.rs"));
    assert_eq!(parsed[0].files[1].added, Some(2));
    assert_eq!(parsed[0].files[1].deleted, Some(1));
    assert!(!parsed[0].files[1].binary);
    assert_eq!(
        parsed[0].files[2].new_path.as_deref(),
        Some("assets/icon.png")
    );
    assert_eq!(parsed[0].files[2].added, None);
    assert_eq!(parsed[0].files[2].deleted, None);
    assert!(parsed[0].files[2].binary);
    assert_eq!(parsed[1].parents, [prev]);
    assert_eq!(parsed[1].files.len(), 1);
}
