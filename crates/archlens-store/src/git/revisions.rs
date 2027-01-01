use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::GitCaptureError;
use super::entries::GIT_TIMEOUT;
use super::process::{run_readonly_git, spawn_git};

// @topic git-revision-capture
/// The root of the checkout holding `target`, if it is in one.
pub fn git_top_level(target: &Path) -> Option<PathBuf> {
    let args = ["rev-parse", "--show-toplevel"];
    let output = spawn_git(target, &args, None, Duration::from_secs(10)).ok()?;
    let top = String::from_utf8_lossy(output.stdout()).trim().to_string();
    (output.code() == Some(0) && !top.is_empty()).then(|| top.into())
}

// @topic git-revision-capture
pub fn resolve_revision(repo: &Path, rev: &str) -> Result<String, GitCaptureError> {
    if rev.is_empty() || rev.starts_with('-') || rev.bytes().any(|b| b < 0x20) {
        return Err(GitCaptureError::Invalid("Invalid Git revision".into()));
    }
    let spec = format!("{rev}^{{commit}}");
    let out = run_readonly_git(
        repo,
        &["rev-parse", "--verify", "--end-of-options", &spec],
        None,
    )?;
    let sha = String::from_utf8_lossy(&out).trim().to_string();
    if !(40..=64).contains(&sha.len())
        || !sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err(GitCaptureError::Invalid(
            "Git returned invalid commit id".into(),
        ));
    }
    Ok(sha)
}

// @topic git-revision-capture
pub fn merge_base(repo: &Path, base: &str, head: &str) -> Result<String, GitCaptureError> {
    let b = resolve_revision(repo, base)?;
    let h = resolve_revision(repo, head)?;
    let out = run_readonly_git(repo, &["merge-base", &b, &h], None)?;
    Ok(String::from_utf8_lossy(&out).trim().to_string())
}

// @topic git-revision-capture
pub fn is_ancestor(repo: &Path, ancestor: &str, descendant: &str) -> Option<bool> {
    let anc = resolve_revision(repo, ancestor).ok()?;
    let desc = resolve_revision(repo, descendant).ok()?;
    let args = ["merge-base", "--is-ancestor", &anc, &desc];
    let output = spawn_git(repo, &args, None, GIT_TIMEOUT).ok()?;
    let _ = std::io::stderr().write_all(output.stderr());
    match output.code() {
        Some(0) => Some(true),
        Some(1) => Some(false),
        _ => None,
    }
}

// @topic git-revision-capture
pub fn renamed_paths(
    repo: &Path,
    base: &str,
    head: &str,
) -> Result<BTreeMap<String, String>, GitCaptureError> {
    let b = resolve_revision(repo, base)?;
    let h = resolve_revision(repo, head)?;
    let out = run_readonly_git(
        repo,
        &[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--name-status",
            "-z",
            "-M",
            &b,
            &h,
            "--",
        ],
        None,
    )?;
    let parts: Vec<&[u8]> = out.split(|&b| b == 0).collect();
    let mut renames = BTreeMap::new();
    let mut i = 0usize;
    while i + 1 < parts.len() {
        let status = String::from_utf8_lossy(parts[i]);
        i += 1;
        if status.is_empty() {
            break;
        }
        let old = String::from_utf8_lossy(parts[i]).to_string();
        i += 1;
        if (status.starts_with('R') || status.starts_with('C')) && i < parts.len() {
            let next = String::from_utf8_lossy(parts[i]).to_string();
            i += 1;
            if status.starts_with('R') {
                renames.insert(next, old);
            }
        }
    }
    Ok(renames)
}
