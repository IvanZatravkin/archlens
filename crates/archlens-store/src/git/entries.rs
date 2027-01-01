use archlens_types::languages::is_secret_env_file;
use std::path::Path;
use std::time::Duration;

use archlens_core::js::node_fs_error;
use archlens_core::util::{assert_path, is_config, is_source};
use archlens_engine::path_selected;
use archlens_types::snapshot::Config;

use super::GitCaptureError;

pub(super) const MAX_BUFFER: u64 = 256 * 1024 * 1024;
pub(super) const GIT_TIMEOUT: Duration = Duration::from_secs(120);
pub(super) const MISSING_SOURCE_BLOB: &str = "A Git source blob is missing locally. Fetch required objects yourself before running; automatic fetching is disabled.";

pub const DEFAULT_MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
pub const DEFAULT_MAX_FILES: usize = 20_000;
pub const DEFAULT_MAX_TOTAL_BYTES: u64 = 128 * 1024 * 1024;

/// The error Node throws for the same failed file system call.
pub(super) fn fs_error(error: std::io::Error, syscall: &str, path: &Path) -> GitCaptureError {
    match node_fs_error(error.kind(), syscall, &path.to_string_lossy()) {
        Some(message) => GitCaptureError::Invalid(message),
        None => GitCaptureError::Io(error),
    }
}

/// `assertPath`, as a capture error.
pub(super) fn assert_safe_path(file: &str) -> Result<(), GitCaptureError> {
    assert_path(file).map_err(GitCaptureError::Invalid)
}

/// `isSource` or `isConfig`: what `readGit` and `readDirectory` read.
pub(super) fn is_source_or_config(file: &str) -> bool {
    is_source(file) || is_config(file)
}

fn is_obvious_binary(file: &str) -> bool {
    let lower = file.to_ascii_lowercase();
    [
        ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".ico", ".woff", ".woff2", ".ttf",
        ".otf", ".zip", ".gz", ".7z", ".pdf", ".wasm", ".mp3", ".mp4", ".ogg", ".wav", ".exe",
        ".dll", ".so", ".bin",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

pub(super) fn decode_utf8_no_nul(bytes: &[u8]) -> Option<String> {
    if bytes.contains(&0) {
        return None;
    }
    // A byte order mark stays in the text, as `TextDecoder` with `ignoreBOM` leaves it.
    std::str::from_utf8(bytes).ok().map(str::to_string)
}

pub(super) fn classify_entry(file: &str, mode: &str, size: u64, config: &Config) -> &'static str {
    if mode == "160000" {
        return "submodule";
    }
    if mode == "120000" {
        return "symlink";
    }
    if !path_selected(file, config) || is_secret_env_file(file) {
        return "excluded";
    }
    if is_obvious_binary(file) {
        return "binary";
    }
    if size > config.max_file_bytes.unwrap_or(DEFAULT_MAX_FILE_BYTES) {
        return "oversize";
    }
    "embedded"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_files_are_listed_without_their_contents() {
        let config = Config::default();
        for file in [
            ".env",
            ".env.local",
            "apps/web/.env.production",
            ".envrc",
            "deploy/production.env",
        ] {
            assert_eq!(
                classify_entry(file, "100644", 1, &config),
                "excluded",
                "{file}"
            );
        }
        for file in [".env.example", ".env.sample", ".env.template"] {
            assert_eq!(
                classify_entry(file, "100644", 1, &config),
                "embedded",
                "{file}"
            );
        }
    }
}
