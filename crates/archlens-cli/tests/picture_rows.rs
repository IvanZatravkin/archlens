//! Exercise both rendering commands with real, inert directory captures.
use archlens_core::connectors::checks::DEFAULT_MAX_INPUT_BYTES;
use std::fs;
use std::path::Path;
use std::process::Command;

fn run(dir: &Path, args: &[&str], success: bool) -> String {
    let output = Command::new(env!("CARGO_BIN_EXE_archlens"))
        .current_dir(dir)
        .args(args)
        .output()
        .unwrap();
    let log = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(output.status.success(), success, "{args:?}: {log}");
    log
}

fn capture(dir: &Path) {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/authoring/lighthouse");
    fs::create_dir(dir.join("source")).unwrap();
    fs::copy(fixture.join("source/bloom.js"), dir.join("source/bloom.js")).unwrap();
    fs::copy(
        fixture.join("lighthouse.report.yaml"),
        dir.join("rows.yaml"),
    )
    .unwrap();
    fs::create_dir(dir.join("art")).unwrap();
    for file in fs::read_dir(fixture.join("art")).unwrap() {
        let file = file.unwrap();
        fs::copy(file.path(), dir.join("art").join(file.file_name())).unwrap();
    }
    run(
        dir,
        &[
            "review",
            "--base-dir",
            "source",
            "--head-dir",
            "source",
            "--no-html",
            "--out",
            "review",
        ],
        true,
    );
}

const INPUT: &[&str] = &["--report", "rows.yaml", "--review", "review", "--no-cache"];

#[test]
fn lighthouse_render_commands_agree_on_each_occurrence() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    capture(dir);
    let render = |mode: &[&str], target: &str| {
        run(
            dir,
            &[mode, INPUT, &["--art", "art", "--out", target]].concat(),
            true,
        );
        let read = |file: &str| fs::read_to_string(dir.join(target).join(file)).unwrap();
        (read("report.html"), read("report.txt"))
    };
    let (page, text) = render(&["report", "render"], "direct");
    let checked = render(&["report", "check", "--render"], "checked");
    assert_eq!(page, checked.0);
    assert_eq!(text, checked.1);
    assert_eq!(page.matches("<figure>").count(), 6);
    assert_eq!(page.matches("data:image/png;base64,").count(), 6);
    assert_eq!(page.matches("<h3><b>").count(), 4);
    assert!(!text.contains("base64"));
    for output in [&page, &text] {
        for phrase in [
            "Where to look",
            "Both set the blur to 24 px",
            "A halo spills beyond",
            "Each upright is distinct",
        ] {
            assert_eq!(output.matches(phrase).count(), 1, "{phrase}");
        }
        assert!(output.find("Where to look") < output.find("Both set the blur"));
    }
    let blur = text
        .split_once("3. Spread the light")
        .unwrap()
        .1
        .split_once("4. Add the glow")
        .unwrap()
        .0;
    assert!(blur.contains("bloom.js:6-6@head") && blur.contains("bloom.js:26-33@head"));
    let (wide, detail) = text.split_once("The railing up close").unwrap();
    assert!(wide.contains("bloom.js:7-7@head"));
    assert!(detail.contains("bloom.js:6-7@head"));
}

#[test]
fn unsuitable_art_never_creates_the_output_directory() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    capture(dir);
    let refuse = |args: &[&str], cause: &str| {
        let log = run(
            dir,
            &[
                &["report", "render"][..],
                INPUT,
                args,
                &["--out", "refused"],
            ]
            .concat(),
            false,
        );
        assert!(log.contains(cause), "{log}");
        assert!(!dir.join("refused").exists());
    };
    refuse(&[], "--art");
    refuse(&["--art", "missing"], "missing");
    let art = &["--art", "art"];
    let original = fs::read_to_string(dir.join("rows.yaml")).unwrap();
    fs::write(
        dir.join("rows.yaml"),
        original.replace("[220, 38, 258, 128]", "[620, 38, 258, 128]"),
    )
    .unwrap();
    refuse(art, "crop");
    fs::write(dir.join("rows.yaml"), &original).unwrap();
    let glow = dir.join("art/glow.png");
    let mut bytes = fs::read(&glow).unwrap();
    bytes[16..20].copy_from_slice(&639u32.to_be_bytes());
    fs::write(&glow, bytes).unwrap();
    refuse(art, "proportions");
    fs::File::create(&glow)
        .unwrap()
        .set_len(DEFAULT_MAX_INPUT_BYTES / 2 + 1)
        .unwrap();
    refuse(art, "byte cap");
    fs::remove_file(&glow).unwrap();
    refuse(art, "glow.png");
    run(dir, &[&["report", "check"][..], INPUT].concat(), true);
    fs::write(
        dir.join("rows.yaml"),
        original.replace("lines: \"6\"", "lines: \"9999\""),
    )
    .unwrap();
    refuse(art, "not a real range");
}
