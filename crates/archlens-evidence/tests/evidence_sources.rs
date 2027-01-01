use std::collections::BTreeSet;

#[test]
fn every_folder_has_one_source() {
    let (_, list) = include_str!("../src/lib.rs")
        .split_once("sources! {")
        .unwrap();
    let registered: BTreeSet<_> = list
        .split_once('}')
        .unwrap()
        .0
        .split(',')
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .collect();
    let root = concat!(env!("CARGO_MANIFEST_DIR"), "/src");
    let mut folders = BTreeSet::new();
    for entry in std::fs::read_dir(root).unwrap() {
        let entry = entry.unwrap();
        let name = entry.file_name().into_string().unwrap();
        if entry.file_type().unwrap().is_dir() {
            folders.insert(name);
        } else if name.ends_with(".rs") {
            assert_eq!(name, "lib.rs", "each source needs a folder");
        }
    }
    assert_eq!(folders, registered);
}
