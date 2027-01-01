use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use super::GitCaptureError;
use super::entries::{GIT_TIMEOUT, MAX_BUFFER};

pub const READONLY_GIT_FLAGS: &[&str] = &[
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "gc.auto=0",
    "-c",
    "maintenance.auto=false",
];

pub(super) struct GitOutput {
    code: Option<i32>,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    command: String,
}

impl GitOutput {
    pub(super) fn code(&self) -> Option<i32> {
        self.code
    }

    pub(super) fn stdout(&self) -> &[u8] {
        &self.stdout
    }

    pub(super) fn stderr(&self) -> &[u8] {
        &self.stderr
    }

    fn into_stdout(self) -> Vec<u8> {
        self.stdout
    }

    /// The message of the error `execFileSync` throws.
    fn failure(&self) -> GitCaptureError {
        let mut message = format!("Command failed: {}", self.command);
        if !self.stderr.is_empty() {
            message.push('\n');
            message.push_str(&String::from_utf8_lossy(&self.stderr));
        }
        GitCaptureError::Git(message)
    }
}

/// Runs `git` with hooks, fsmonitor, auto-gc and lazy fetch disabled.
pub(super) fn spawn_git(
    repo: &Path,
    args: &[&str],
    input: Option<&[u8]>,
    timeout: Duration,
) -> Result<GitOutput, GitCaptureError> {
    let repo_text = repo.to_string_lossy();
    let command = ["git"]
        .iter()
        .chain(READONLY_GIT_FLAGS)
        .chain(&["-C", &repo_text])
        .chain(args)
        .copied()
        .collect::<Vec<_>>()
        .join(" ");
    let mut child = Command::new("git")
        .args(READONLY_GIT_FLAGS)
        .arg("-C")
        .arg(repo)
        .args(args)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "")
        .env("GIT_PROTOCOL_FROM_USER", "0")
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => GitCaptureError::Git("spawnSync git ENOENT".into()),
            _ => GitCaptureError::Io(e),
        })?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().expect("piped");
    let mut stderr = child.stderr.take().expect("piped");
    // Git answers while it is still being asked, so every pipe needs its own thread.
    let (stdout, stderr, timed_out) = thread::scope(|scope| {
        if let (Some(mut pipe), Some(input)) = (stdin, input) {
            // Git may stop reading early; its exit status then says why.
            scope.spawn(move || pipe.write_all(input));
        }
        let (done, finished) = mpsc::channel();
        let out = scope.spawn(move || {
            let mut bytes = Vec::new();
            let read = stdout.take(MAX_BUFFER + 1).read_to_end(&mut bytes);
            let _ = done.send(());
            read.map(|_| bytes)
        });
        let err = scope.spawn(move || {
            let mut bytes = Vec::new();
            stderr.read_to_end(&mut bytes).map(|_| bytes)
        });
        let timed_out = finished.recv_timeout(timeout).is_err();
        if timed_out {
            // Fails only for a child that already exited.
            let _ = child.kill();
        }
        (
            out.join().expect("reader does not panic"),
            err.join().expect("reader does not panic"),
            timed_out,
        )
    });
    let status = child.wait()?;
    if timed_out {
        return Err(GitCaptureError::Git("spawnSync git ETIMEDOUT".into()));
    }
    let stdout = stdout?;
    if stdout.len() as u64 > MAX_BUFFER {
        return Err(GitCaptureError::Git("spawnSync git ENOBUFS".into()));
    }
    Ok(GitOutput {
        code: status.code(),
        stdout,
        stderr: stderr?,
        command,
    })
}

// @topic git-revision-capture
/// Runs read-only `git` against `repo`, passing its stderr on as `execFileSync` does.
pub fn run_readonly_git(
    repo: &Path,
    args: &[&str],
    stdin_bytes: Option<&[u8]>,
) -> Result<Vec<u8>, GitCaptureError> {
    let output = spawn_git(repo, args, stdin_bytes, GIT_TIMEOUT)?;
    // A closed stderr must not fail a capture.
    let _ = std::io::stderr().write_all(output.stderr());
    if output.code() != Some(0) {
        return Err(output.failure());
    }
    Ok(output.into_stdout())
}

pub(super) fn batch_read_blobs(
    repo: &Path,
    oids: &[(&str, u64)],
    invalid: &str,
) -> Result<Vec<Vec<u8>>, GitCaptureError> {
    if oids.is_empty() {
        return Ok(Vec::new());
    }
    let mut request = String::with_capacity(oids.len() * 41);
    for (oid, _) in oids {
        request.push_str(oid);
        request.push('\n');
    }
    let output = run_readonly_git(repo, &["cat-file", "--batch"], Some(request.as_bytes()))?;
    let invalid = || GitCaptureError::Git(invalid.to_string());
    let mut rest = output.as_slice();
    let mut results = Vec::with_capacity(oids.len());
    for &(oid, size) in oids {
        let newline = rest.iter().position(|&b| b == b'\n').ok_or_else(invalid)?;
        if rest[..newline] != *format!("{oid} blob {size}").as_bytes() {
            return Err(invalid());
        }
        rest = &rest[newline + 1..];
        let size = usize::try_from(size).map_err(|_| invalid())?;
        results.push(rest.get(..size).ok_or_else(invalid)?.to_vec());
        rest = rest.get(size + 1..).ok_or_else(invalid)?;
    }
    Ok(results)
}

pub(super) fn batch_read_blobs_if_large(
    repo: &Path,
    oids: &[(&str, u64)],
    invalid: &str,
) -> Result<Vec<Vec<u8>>, GitCaptureError> {
    if oids.len() < 512 {
        return batch_read_blobs(repo, oids, invalid);
    }

    let framed_bytes = oids.iter().try_fold(0_u64, |total, (oid, size)| {
        let header_bytes = u64::try_from(oid.len()).ok()?.checked_add(32)?;
        total.checked_add(header_bytes)?.checked_add(*size)
    });
    // Keep the estimated Git response within the stdout capture bound.
    if framed_bytes.is_none_or(|bytes| bytes > MAX_BUFFER) {
        return batch_read_blobs(repo, oids, invalid);
    }

    let split = oids.len() / 2;

    let (left, right) = thread::scope(|scope| {
        let right = scope.spawn(|| batch_read_blobs(repo, &oids[split..], invalid));
        let left = batch_read_blobs(repo, &oids[..split], invalid);
        (left, right.join().expect("Git batch worker does not panic"))
    });
    let mut blobs = left?;
    blobs.extend(right?);
    Ok(blobs)
}
