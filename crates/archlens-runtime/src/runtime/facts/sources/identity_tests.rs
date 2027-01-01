use indexmap::IndexSet;

use super::{BundleUrl, SourceResolution, match_script_url, resolve_original_source};

#[derive(Debug, PartialEq, Eq)]
struct Bundle(&'static str);

impl BundleUrl for Bundle {
    fn url(&self) -> &str {
        self.0
    }
}

fn matched<'a>(url: &str, bundles: &'a [Bundle]) -> Option<&'a str> {
    match_script_url(url, bundles).map(|bundle| bundle.url())
}

#[test]
fn bundle_directory_suffixes_keep_script_identity() {
    let nested = [Bundle("bundle/a/index.js"), Bundle("bundle/b/index.js")];
    assert_eq!(
        matched("file:///repo/dist/a/index.js", &nested),
        Some("bundle/a/index.js")
    );
    assert_eq!(
        matched("file:///repo/dist/b/index.js", &nested),
        Some("bundle/b/index.js")
    );
    assert!(matched("file:///repo/dist/c/index.js", &nested).is_none());
    let flat = [Bundle("bundle/index.js")];
    assert_eq!(
        matched("file:///repo/dist/index.js", &flat),
        Some("bundle/index.js")
    );
    assert!(matched("file:///repo/dist/a/index.js", &flat).is_none());
    let exact = [
        Bundle("bundle/index.js"),
        Bundle(r"dist\index.js?version=2"),
    ];
    assert_eq!(
        matched("dist/index.js#main", &exact),
        Some(r"dist\index.js?version=2")
    );
}

#[test]
fn absolute_sources_must_stay_under_the_exact_source_root() {
    let files: IndexSet<String> = ["index.js"].map(String::from).into();
    let captured = SourceResolution::Captured {
        file: "index.js".into(),
    };
    assert_eq!(
        resolve_original_source("file:///repo/index.js", &files, Some("/repo")),
        captured
    );
    assert_eq!(
        resolve_original_source("file:///repo/lib/index.js", &files, Some("/repo")),
        SourceResolution::External
    );
    assert_eq!(
        resolve_original_source("file:///build/repo/index.js", &files, Some("/build/repo")),
        captured
    );
}
