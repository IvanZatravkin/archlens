use super::Checked;
use crate::resolution::panel;
use crate::section::Resolution;
use archlens_report_model::doc::{Raw, ReportFileError};
use archlens_report_model::records::{PanelKind, ResolvedAnchor};
use archlens_report_model::sections::{
    FrameSource, Illustration, IllustrationFrame, IllustrationRow, IllustrationRows,
};

fn excerpt(ctx: &Resolution<'_, '_>, first: &ResolvedAnchor) -> String {
    let Some(lines) = ctx.facts.lines(first.side, &first.file) else {
        return String::new();
    };
    let start = first.line.saturating_sub(1) as usize;
    let slice = lines.get(start..first.end_line as usize).unwrap_or(&[]);
    let mut nonblank = slice.iter().copied().filter(|line| !line.trim().is_empty());
    let first = nonblank.next().unwrap_or_default();
    let mut prefix = &first[..first.len() - first.trim_start_matches([' ', '\t']).len()];
    for line in nonblank {
        let length = prefix
            .bytes()
            .zip(line.bytes())
            .take_while(|(a, b)| a == b)
            .count();
        prefix = &prefix[..length];
    }
    slice
        .iter()
        .map(|line| line.strip_prefix(prefix).unwrap_or(line))
        .collect::<Vec<_>>()
        .join("\n")
}

pub(in crate::sections) fn resolve(
    spec: Option<&Raw>,
    checked: &Checked,
    ctx: &mut Resolution<'_, '_>,
) -> Result<Option<Illustration>, ReportFileError> {
    let (Some(_), Some(checked)) = (spec.and_then(Raw::as_map), checked) else {
        return Ok(None);
    };
    let mut rows = Vec::new();
    for (ri, row) in checked.rows.iter().enumerate() {
        let mut frames = Vec::new();
        for (fi, frame) in row.frames.iter().enumerate() {
            let first = frame.source.first().cloned().ok_or_else(|| {
                ReportFileError("illustration frame has no resolved source".into())
            })?;
            let excerpt = excerpt(ctx, &first);
            let mut id = format!("illustration-{}-{}", ri + 1, fi + 1);
            let stem = id.clone();
            let mut suffix = 2;
            while ctx.panels.iter().any(|panel| panel.id == id) {
                id = format!("{stem}-{suffix}");
                suffix += 1;
            }
            let mut item = panel(id.clone(), PanelKind::Box, frame.title.clone());
            if let Some(name) = &frame.png {
                let crop = row.crop.map_or_else(String::new, |[x, y, w, h]| {
                    format!(" · crop {x}, {y}, {w}, {h}")
                });
                item.authored = Some(Raw::Str(format!(
                    "Author image · {name}{crop} · {}",
                    checked.credit
                )));
            }
            item.code = frame
                .source
                .iter()
                .map(|anchor| {
                    ctx.snippets.snippet(
                        anchor.side,
                        &anchor.file,
                        anchor.line,
                        anchor.end_line,
                        None,
                        anchor.quote.as_deref(),
                    )
                })
                .collect();
            item.explore = ctx.snippets.explore(&frame.source);
            ctx.panels.push(item);
            frames.push(IllustrationFrame {
                title: frame.title.clone(),
                png: frame.png.clone(),
                alt: frame.alt.clone(),
                caption: frame.caption.clone(),
                source: FrameSource {
                    panel_id: id,
                    first,
                    excerpt,
                },
                facts: frame.facts.clone(),
            });
        }
        rows.push(IllustrationRow {
            mode: row.mode,
            title: row.title.clone(),
            note: row.note.clone(),
            crop: row.crop,
            frames,
            notes: row.notes.clone(),
        });
    }
    Ok(Some(Illustration::new(IllustrationRows {
        credit: checked.credit.clone(),
        rows,
    })))
}
