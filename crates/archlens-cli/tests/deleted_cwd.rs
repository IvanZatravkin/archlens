//! A command stops where the current directory cannot be read, rather than write somewhere else.
#![cfg(unix)]

use std::fs;
use std::process::Command;

#[test]
fn a_deleted_current_directory_is_an_error() {
    let temp = tempfile::tempdir().expect("temp dir");
    let report = temp.path().join("review");
    for command in ["pictures", "summaries"] {
        let gone = temp.path().join(command);
        fs::create_dir(&gone).expect("a folder to delete");
        let done = Command::new("sh")
            .args(["-c", r#"cd "$1" && rmdir "$1" && shift && exec "$@""#, "sh"])
            .arg(&gone)
            .args([
                env!("CARGO_BIN_EXE_archlens"),
                command,
                "--out",
                "x",
                "--report",
            ])
            .arg(&report)
            .output()
            .expect("the shell runs");
        let said = String::from_utf8_lossy(&done.stderr);
        assert_eq!(done.status.code(), Some(1), "{command}: {said}");
        assert!(
            said.contains("Cannot read the current directory: "),
            "{command}: {said}"
        );
    }
}
