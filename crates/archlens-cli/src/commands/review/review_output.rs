use std::path::{Path, PathBuf};

use archlens_core::ReviewViewsData;
use archlens_core::js::{path_join, to_fixed};
use archlens_store::cache::{CacheLayout, CacheRunStats, format_cache_summary, prune_cache};
use archlens_store::review_page::{HtmlOptions, write_review_html};
use archlens_store::review_writer::write_review_tree;

use crate::fs_message;
use crate::print_error_line;
use crate::viewer_assets;

use super::NO_VIEWER;

/// Prunes after a run that wrote and reports what the cache then holds.
pub(super) fn cache_line(
    layout: &CacheLayout,
    stats: &mut CacheRunStats,
) -> Result<String, String> {
    if stats.store_writes > 0 || stats.bundle_writes > 0 {
        let totals =
            prune_cache(layout, None, None, Some(stats)).map_err(|error| error.to_string())?;
        stats.pruned = Some(totals);
    }
    Ok(format_cache_summary(layout, stats))
}

/// The bytes of the files below `directory`; links are not followed.
fn directory_bytes(directory: &Path) -> Result<u64, String> {
    let shown = directory.to_string_lossy();
    let failed = |error: std::io::Error| fs_message(&error, "scandir", &shown);
    let mut total = 0;
    for entry in std::fs::read_dir(directory).map_err(failed)? {
        let entry = entry.map_err(failed)?;
        let kind = entry.file_type().map_err(failed)?;
        if kind.is_dir() {
            total += directory_bytes(&entry.path())?;
        } else if kind.is_file() {
            total += entry.metadata().map_err(failed)?.len();
        }
    }
    Ok(total)
}

fn format_size(name: &str, bytes: u64) -> String {
    format!(
        "{name}: {bytes} bytes ({} MB)",
        to_fixed(bytes as f64 / 1024.0 / 1024.0, 2)
    )
}

/// Writes the folder tree and the page, and says what was written.
pub(super) fn write_output(
    out: &str,
    data: &mut ReviewViewsData,
    html: bool,
) -> Result<(), String> {
    let dir = PathBuf::from(out);
    let written = write_review_tree(&dir, data).map_err(|error| error.to_string())?;
    let mut refused = false;
    if html {
        let assets = viewer_assets().ok_or(NO_VIEWER)?;
        let options = HtmlOptions {
            uncompressed: std::env::var("ARCHLENS_UNCOMPRESSED").is_ok_and(|value| value == "1"),
            ..HtmlOptions::default()
        };
        let reason = write_review_html(&dir, data, &written, &assets, options)
            .map_err(|error| error.to_string())?;
        if let Some(reason) = reason {
            print_error_line(&reason);
            refused = true;
        }
    }
    let report = path_join(&[out, "report"]);
    let mut sizes = vec![format_size("report", directory_bytes(Path::new(&report))?)];
    for name in ["history.json", "review.html"] {
        let file = path_join(&[out, name]);
        if let Ok(meta) = std::fs::metadata(&file) {
            sizes.push(format_size(name, meta.len()));
        }
    }
    let actual = if !html || refused {
        report
    } else {
        path_join(&[out, "review.html"])
    };
    let changed = data
        .artifacts
        .iter()
        .filter(|artifact| artifact.status != "unchanged")
        .count();
    print_error_line(&format!(
        "Wrote {actual}; {changed} changed paths. Contains source; keep private."
    ));
    print_error_line(&format!("Written sizes: {}.", sizes.join(", ")));
    Ok(())
}
