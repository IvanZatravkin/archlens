use archlens_core::js::object_entries;
use archlens_drawing::escape_xml as esc;

use crate::elk::ElkLayout;
use crate::picture::{PictureGeometry, kind_words, kinds, layout_picture, picture_svg, tip_path};
use archlens_report_model::doc::ReportFileError;
use archlens_report_model::js_raw::truthy;
use archlens_report_model::model::{ReportLane, ReportPicture, ReportTypeModel};

/// `html.replace(/<\/section>$/, replacement)`, with the `$` patterns a replacement string has.
fn replace_closing_section(html: String, replacement: &str) -> String {
    const CLOSING: &str = "</section>";
    let Some(before) = html.strip_suffix(CLOSING) else {
        return html;
    };
    let mut out = before.to_string();
    let mut rest = replacement;
    while let Some(at) = rest.find('$') {
        out.push_str(&rest[..at]);
        rest = &rest[at + 1..];
        let (text, taken) = match rest.bytes().next() {
            Some(b'$') => ("$", 1),
            Some(b'&') => (CLOSING, 1),
            Some(b'`') => (before, 1),
            Some(b'\'') => ("", 1),
            _ => ("$", 0),
        };
        out.push_str(text);
        rest = &rest[taken..];
    }
    out.push_str(rest);
    out
}

fn render_picture_omitted(picture: &ReportPicture) -> String {
    let links = &picture.omitted_links;
    let notes = &picture.omitted_notes;
    if links.is_empty() && notes.is_empty() {
        return String::new();
    }
    let link_items: String = links
        .iter()
        .map(|link| {
            let samples: Vec<String> = link
                .samples
                .iter()
                .map(|s| format!(r#"<span class="mono">{}:{}</span>"#, esc(&s.file), s.line))
                .collect();
            let samples = if samples.is_empty() {
                String::new()
            } else {
                format!(" ({})", samples.join(", "))
            };
            let changed = if link.changed {
                format!(
                    r#" <span class="pill modified">changed ({}/{})</span>"#,
                    link.changed_sites, link.sites
                )
            } else {
                String::new()
            };
            format!(
                r#"<li><span class="mono">{} → {}</span>: {} site{}{changed}{samples}</li>"#,
                esc(&link.from),
                esc(&link.to),
                link.sites,
                if link.sites == 1 { "" } else { "s" }
            )
        })
        .collect();
    let note_items: String = notes
        .iter()
        .map(|n| format!(r#"<li class="hint">{}</li>"#, esc(n)))
        .collect();
    let drawn = if links.is_empty() {
        String::new()
    } else {
        format!(
            r#"<p class="hint">Not drawn between drawn boxes ({}):</p><ul>{link_items}</ul>"#,
            links.len()
        )
    };
    let noted = if note_items.is_empty() {
        String::new()
    } else {
        format!(r#"<ul class="pic-omitted-notes">{note_items}</ul>"#)
    };
    format!(r#"<div class="pic-omitted">{drawn}{noted}</div>"#)
}

fn render_picture_authored_notes(picture: &ReportPicture) -> String {
    let mut out = String::new();
    if let Some(empty) = truthy(&picture.empty) {
        out.push_str(&format!(
            r#"<p class="hint pic-authored"><span class="au">authored</span>empty lane caption: {}</p>"#,
            esc(empty)
        ));
    }
    if let Some(captions) = &picture.lane_empty {
        for (lane, caption) in object_entries(captions) {
            out.push_str(&format!(
                r#"<p class="hint pic-authored"><span class="au">authored</span>{} empty caption: {}</p>"#,
                esc(lane),
                esc(caption)
            ));
        }
    }
    out
}

fn render_picture_section(geometry: &PictureGeometry) -> String {
    let base = picture_svg(geometry);
    let extra = render_picture_authored_notes(&geometry.picture)
        + &render_picture_omitted(&geometry.picture);
    if extra.is_empty() {
        return base;
    }
    replace_closing_section(base, &format!("{extra}</section>"))
}

fn legend(single: bool, ports: bool) -> String {
    let items: String = kinds()
        .iter()
        .map(|&k| {
            format!(
                r#"<span class="{}"><svg width="30" height="10" aria-hidden="true"><path class="w" d="M1,5L22,5"/><path class="tip" d="{}" transform="translate(20 0)"/></svg>{}</span>"#,
                k.as_str(),
                tip_path(k),
                kind_words(k)
            )
        })
        .collect();
    format!(
        r#"<div class="legend">{items}<span>{}{}click or press Enter on any box, arrow or lane header for its code</span></div>"#,
        if ports {
            "a badge on a port means not checked, authored or fault; no badge means its claim was checked (click for how); "
        } else {
            ""
        },
        if single {
            ""
        } else {
            "badges: added · modified · moved; "
        }
    )
}

fn unpanelled_lane_notes(lanes: &[ReportLane]) -> String {
    lanes
        .iter()
        .filter(|lane| truthy(&lane.panel_id).is_none())
        .filter_map(|lane| {
            let caption = truthy(&lane.caption)?;
            Some(format!(
                r#"<p class="hint pic-authored"><span class="au">authored</span>{}: {}</p>"#,
                esc(&lane.label),
                esc(caption)
            ))
        })
        .collect()
}

pub(super) fn render_pictures(
    lanes: &[ReportLane],
    types: &[ReportTypeModel],
    pictures: &[ReportPicture],
    single: bool,
    elk: &mut ElkLayout,
) -> Result<String, ReportFileError> {
    let pictures: String = pictures
        .iter()
        .map(|picture| {
            Ok(render_picture_section(&layout_picture(
                lanes, types, picture, elk,
            )?))
        })
        .collect::<Result<_, ReportFileError>>()?;
    let lane_notes = unpanelled_lane_notes(lanes);
    Ok(if pictures.is_empty() {
        lane_notes
    } else {
        let ports = pictures.contains(r#"class="port-row"#);
        legend(single, ports) + &pictures + &lane_notes
    })
}
