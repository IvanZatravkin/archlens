//! Mirrors `src/cli/pictures.ts`: compact view text, cards and pictures from a saved review.

use super::StackPolicy;

use std::fs;
use std::path::Path;

use archlens_core::js::{object_entries, path_dirname, path_join, path_resolve};
use archlens_core::workspace::folders::FolderResolver;
use archlens_pictures::encode::decide_picture_mode;
use archlens_pictures::model::{
    CardBundle, CoverageSource, GateMode, GateOutcome, PictureRenderResult, RuntimeSource,
    ViewBuildInput,
};
use archlens_pictures::raster::render_svg_to_png;
use archlens_pictures::verify::{PngSize, read_png_dimensions};
use archlens_pictures::views::{
    PICTURE_REGISTRY, ViewFacts, ViewRegistryEntry, render_view_picture, view_entry,
};
use archlens_store::review_store::read_review_report;

use crate::args::{OptionKind, ParsedArgs, parse_args};
use crate::inputs::saved_inputs;
use crate::{check_out_file, current_dir, fs_message, print_line};

pub(super) const STACK_POLICY: StackPolicy = StackPolicy::Large;

pub(super) fn help() -> String {
    use archlens_pictures::encode::PICTURE_GATE_BYTES as GATE;
    let ids = PICTURE_REGISTRY.map(|entry| entry.id).join(" | ");
    let examples = PICTURE_REGISTRY.map(|entry| entry.example()).join("\n");
    let mut techniques = Vec::new();
    for &name in PICTURE_REGISTRY.iter().flat_map(|entry| entry.techniques) {
        if !techniques.contains(&name) {
            techniques.push(name);
        }
    }
    let techniques = techniques.join(", ");
    format!(
        "ArchLens agent pictures — render compact view summaries, partner/unit cards, and optional pictures from a review report

  node dist/cli/pictures.js --report reviews/pr
{examples}

Without --view, lists the available views, their default technique, compact-text byte size,
and whether the picture-or-text gate ({GATE} bytes in auto mode) selects text or picture.

With --view, requires --out and writes:
  - picture outcome: <out>/overview.png, <out>/cards/INDEX.txt, and <out>/cards/<folder>.txt
  - text outcome:    <out>/overview.txt (plus <out>/cards/ for text-and-cards-only views)

--report dir               Report directory written by archlens-review (its --out)
--view id                  View to emit: {ids}
--technique name           Drawing technique from the renderer registry ({techniques})
--inputs manifest.json     Optional archlens-inputs.json or runtime.json manifest read as inert data
--inputs-base manifest.json Optional base-revision manifest for runtime-delta comparison
--allow-external-inputs    Allow an input manifest to reference files outside its own folder
--allow-revision-mismatch  Proceed when an input manifest revision differs from capture head/base
--all-folders              link-changes: also list and draw production folders without link changes (default: only changed folders)
--mode mode                Gate mode: auto (default, < {GATE}B -> text, >= {GATE}B -> picture) | picture | text
--out dir                  Output directory (must not already contain files)
--help                     Print this help
"
    )
}

/// `--out`, resolved once: looked at and written as `dir`, named in messages and output as typed.
struct OutDir<'a> {
    typed: &'a str,
    dir: String,
}

impl OutDir<'_> {
    fn path(&self, rel: &str) -> String {
        path_join(&[&self.dir, rel])
    }

    fn shown(&self, rel: &str) -> String {
        path_join(&[self.typed, rel])
    }

    fn write(&self, rel: &str, content: &[u8]) -> Result<(), String> {
        let dest = self.path(rel);
        check_out_file(&self.dir, &dest, rel)?;
        fs::write(dest, content).map_err(|e| fs_message(&e, "open", &self.shown(rel)))
    }

    fn make_dirs(&self, rel: &str) -> Result<(), String> {
        fs::create_dir_all(self.path(rel)).map_err(|e| fs_message(&e, "mkdir", &self.shown(rel)))
    }
}

/// A card is named after a folder of the review; checked for all of them before anything is written.
fn check_card_paths(out: &OutDir<'_>, cards: &CardBundle) -> Result<(), String> {
    for (folder, _) in object_entries(cards.cards.iter()) {
        let rel_file = format!("cards/{folder}.txt");
        check_out_file(&out.dir, &out.path(&rel_file), &rel_file)?;
    }
    Ok(())
}

fn write_card_bundle(out: &OutDir<'_>, cards: &CardBundle) -> Result<(), String> {
    out.make_dirs("cards")?;
    out.write("cards/INDEX.txt", cards.index.as_bytes())?;
    for (folder, content) in object_entries(cards.cards.iter()) {
        let rel = path_join(&["cards", &format!("{folder}.txt")]);
        out.make_dirs(&path_dirname(&rel))?;
        out.write(&rel, content.as_bytes())?;
    }
    Ok(())
}

fn parse_mode(mode: Option<&str>) -> Result<GateMode, String> {
    match mode {
        None | Some("" | "auto") => Ok(GateMode::Auto),
        Some("picture") => Ok(GateMode::Picture),
        Some("text") => Ok(GateMode::Text),
        Some(other) => Err(format!(
            "Invalid --mode {other}; expected auto, picture, or text."
        )),
    }
}

struct ViewArtifacts {
    facts: ViewFacts,
    text: String,
    cards: CardBundle,
}

impl ViewArtifacts {
    fn build(
        entry: &ViewRegistryEntry,
        input: &ViewBuildInput<'_>,
        folders: &FolderResolver,
    ) -> Result<Self, String> {
        let facts = entry.build_facts(input, folders)?;
        let text = facts.encode_text();
        let cards = facts.encode_cards();
        Ok(Self { facts, text, cards })
    }

    fn verify(
        &self,
        render: Option<&PictureRenderResult>,
        png_size: Option<PngSize>,
    ) -> Result<(), String> {
        self.facts.verify(&self.text, &self.cards, render, png_size)
    }
}

fn unknown_view(view_id: &str) -> String {
    let ids: Vec<&str> = PICTURE_REGISTRY.iter().map(|e| e.id).collect();
    format!("Unknown --view {view_id}; available: {}", ids.join(", "))
}

// @topic png-canvas-raster
pub fn run(args: &[String]) -> Result<(), String> {
    archlens_store::manifest::with_manifest_reads(|| run_cli(args))
}

fn run_cli(args: &[String]) -> Result<(), String> {
    use OptionKind::{Boolean, String as Text};
    let v = parse_args(
        args,
        &[
            ("report", Text),
            ("view", Text),
            ("technique", Text),
            ("inputs", Text),
            ("inputs-base", Text),
            ("allow-external-inputs", Boolean),
            ("allow-revision-mismatch", Boolean),
            ("all-folders", Boolean),
            ("mode", Text),
            ("out", Text),
            ("help", Boolean),
        ],
    )?;
    if v.flag("help") {
        print_line(&help());
        return Ok(());
    }
    let cwd = current_dir()?;
    let report = v.non_empty("report").ok_or("--report is required.")?;
    let mode = parse_mode(v.value("mode"))?;
    let mut data = read_review_report(Path::new(report))
        .map_err(|e| e.to_string())?
        .data;
    // One per report: earlier lookups change later labels.
    let folders = FolderResolver::new(&data);
    let allow_revision_mismatch = v.flag("allow-revision-mismatch");
    let loaded = saved_inputs(&data, &v, true)?;
    if let Some(runtime) = &loaded.runtime {
        runtime.attach(&mut data, &folders)?;
    }
    let input = ViewBuildInput {
        report: &data,
        coverage: loaded
            .measured
            .coverage
            .as_ref()
            .or(data.coverage.as_ref())
            .map(CoverageSource::Result),
        runtime: data.runtime.as_ref().map(RuntimeSource::Facts),
        runtime_delta: data.runtime_delta.as_ref(),
        allow_revision_mismatch,
        all_folders: v.flag("all-folders"),
    };

    let Some(view_id) = v.non_empty("view") else {
        if v.non_empty("technique").is_some() {
            return Err("--technique requires --view.".to_string());
        }
        for entry in &PICTURE_REGISTRY {
            let (id, label) = (entry.id, entry.default_technique.unwrap_or("text"));
            if !entry.available(&data) {
                print_line(&format!("{id}\t{label}\t0B\tunavailable"));
                continue;
            }
            let text = ViewArtifacts::build(entry, &input, &folders)?.text;
            let chosen = match decide_picture_mode(&text, mode, !entry.techniques.is_empty()) {
                GateOutcome::Picture => "picture",
                GateOutcome::Text => "text",
            };
            print_line(&format!("{id}\t{label}\t{}B\t{chosen}", text.len()));
        }
        return Ok(());
    };

    write_selected_view(view_id, &v, &cwd, &folders, mode, &input)
}

fn write_selected_view(
    view_id: &str,
    v: &ParsedArgs,
    cwd: &str,
    folders: &FolderResolver,
    mode: GateMode,
    input: &ViewBuildInput<'_>,
) -> Result<(), String> {
    let entry = view_entry(view_id).ok_or_else(|| unknown_view(view_id))?;
    let out = v
        .non_empty("out")
        .ok_or("--out is required when --view is specified.")?;
    // Resolved before it is looked at: as typed, `missing/../..` names nothing that exists.
    let out_dir = OutDir {
        typed: out,
        dir: path_resolve(cwd, &[out]),
    };
    if Path::new(&out_dir.dir).exists() {
        let mut entries = fs::read_dir(&out_dir.dir).map_err(|e| fs_message(&e, "scandir", out))?;
        if entries.next().is_some() {
            return Err(format!(
                "Output directory already exists and is not empty: {out}"
            ));
        }
    }

    let has_picture = !entry.techniques.is_empty();
    let asked = v.value("technique");
    let technique = asked.or(entry.default_technique);
    if !has_picture && (v.non_empty("technique").is_some() || mode == GateMode::Picture) {
        return Err(format!(
            "View {view_id} has no picture renderer (text and cards only)"
        ));
    }
    if let Some(name) = technique.filter(|t| !t.is_empty())
        && !entry.techniques.contains(&name)
    {
        return Err(format!(
            "Unknown --technique {name} for {view_id}; available: {}",
            entry.techniques.join(", ")
        ));
    }

    let built = ViewArtifacts::build(entry, input, folders)?;
    let text_bytes = built.text.len();
    let chosen = decide_picture_mode(&built.text, mode, has_picture);
    fs::create_dir_all(&out_dir.dir).map_err(|e| fs_message(&e, "mkdir", out))?;
    let label = technique.unwrap_or("text");

    if chosen == GateOutcome::Text {
        built.verify(None, None)?;
        let with_cards = !has_picture && entry.has_cards;
        check_out_file(&out_dir.dir, &out_dir.path("overview.txt"), "overview.txt")?;
        if with_cards {
            check_out_file(
                &out_dir.dir,
                &out_dir.path("cards/INDEX.txt"),
                "cards/INDEX.txt",
            )?;
            check_card_paths(&out_dir, &built.cards)?;
        }
        out_dir.write("overview.txt", built.text.as_bytes())?;
        if with_cards {
            write_card_bundle(&out_dir, &built.cards)?;
        }
        let out_text = out_dir.shown("overview.txt");
        print_line(&format!(
            "{view_id}\t{label}\ttext\t{text_bytes}B\t{out_text}"
        ));
        return Ok(());
    }

    let render = render_view_picture(view_id, &built.facts, technique)?;
    let png = render_svg_to_png(&render)?;
    let png_size = read_png_dimensions(&png)?;
    built.verify(Some(&render.picture), Some(png_size))?;
    check_out_file(&out_dir.dir, &out_dir.path("overview.png"), "overview.png")?;
    check_out_file(
        &out_dir.dir,
        &out_dir.path("cards/INDEX.txt"),
        "cards/INDEX.txt",
    )?;
    check_card_paths(&out_dir, &built.cards)?;
    out_dir.write("overview.png", &png)?;
    write_card_bundle(&out_dir, &built.cards)?;
    let out_png = out_dir.shown("overview.png");
    print_line(&format!(
        "{view_id}\t{label}\tpicture\t{text_bytes}B\t{out_png}"
    ));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use archlens_core::model::ReviewViewsData;

    #[test]
    fn a_folder_name_cannot_place_a_card_outside_out() {
        let temp = tempfile::tempdir().expect("temp dir");
        let out = OutDir {
            typed: "out",
            dir: temp.path().join("out").to_str().expect("path").to_string(),
        };
        let cards = CardBundle {
            index: String::new(),
            cards: [("../../escaped".to_string(), "card".to_string())]
                .into_iter()
                .collect(),
        };
        let refused = check_card_paths(&out, &cards);
        assert_eq!(
            refused,
            Err("Refusing to write file outside --out: cards/../../escaped.txt".to_string())
        );
    }

    #[test]
    fn pictures_inputs_refuses_files_outside_manifest_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let report_dir = tmp.path().join("report");
        let list_dir = tmp.path().join("list");
        let outside_dir = tmp.path().join("outside");
        fs::create_dir_all(&list_dir).unwrap();
        fs::create_dir_all(&outside_dir).unwrap();

        let case: serde_json::Value = serde_json::from_str(include_str!(
            "../../../archlens-store/src/review_writer_case.json"
        ))
        .unwrap();
        let mut data: ReviewViewsData = serde_json::from_value(case["data"].clone()).unwrap();
        archlens_store::review_writer::write_review_tree(&report_dir, &mut data).unwrap();

        let cov = outside_dir.join("cov.json");
        let cov_text = "{}";
        fs::write(&cov, cov_text).unwrap();
        let manifest = list_dir.join("inputs.json");
        let manifest_json = serde_json::json!({
            "schemaVersion": 1,
            "inputs": [{
                "kind": "istanbul-coverage",
                "path": "../outside/cov.json",
                "sha256": archlens_engine::sha256_hex(cov_text)
            }]
        });
        fs::write(&manifest, manifest_json.to_string()).unwrap();

        let args = vec![
            "--report".to_string(),
            report_dir.to_string_lossy().into_owned(),
            "--inputs".to_string(),
            manifest.to_string_lossy().into_owned(),
        ];
        let err = run(&args).expect_err("external input must be refused without flag");
        assert!(err.contains("outside manifest folder"), "{err}");

        let mut allowed_args = args;
        allowed_args.push("--allow-external-inputs".to_string());
        let allowed = run(&allowed_args);
        if let Err(ref e) = allowed {
            assert!(
                !e.contains("outside manifest folder"),
                "flag should allow external input, got: {e}"
            );
        }
    }
}
