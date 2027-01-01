use super::picture::layout_time_picture;
use crate::elk::ElkLayout;
use crate::html_values::or_empty;
use archlens_core::js::number_to_string as num;
use archlens_drawing::escape_xml as esc;
use archlens_report_model::doc::ReportFileError;
use archlens_report_model::sections::Timings as Model;
use archlens_report_model::sections::{
    TextAnchor, TimeBarKind, TimeGroupGeometry, TimePictureGeometry, TimeTextRun,
};

pub(in crate::sections) fn html(
    timings: &Model,
    _: &mut ElkLayout,
) -> Result<String, ReportFileError> {
    Ok(render_time_picture(&layout_time_picture(timings)))
}

const TIME_LEGEND: &str = r##"<div class="legend"><span><svg class="tlegend-swatch" width="44" height="12" aria-hidden="true"><rect x="1" y="1" width="12" height="10" rx="2" style="fill:var(--al-heat-low);stroke:var(--al-ink)"/><rect x="16" y="1" width="12" height="10" rx="2" style="fill:var(--al-heat-mid);stroke:var(--al-ink)"/><rect x="31" y="1" width="12" height="10" rx="2" style="fill:var(--al-heat-high);stroke:var(--al-ink)"/></svg>shorter → longer measured span</span><span><svg class="tlegend-swatch" width="18" height="12" aria-hidden="true"><defs><pattern id="time-legend-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" style="fill:var(--al-surface)"/><line x1="0" y1="0" x2="0" y2="6" style="stroke:var(--al-line);stroke-width:1.5"/></pattern></defs><rect x="1" y="1" width="16" height="10" rx="2" fill="url(#time-legend-hatch)" style="stroke:var(--al-line)"/></svg>not measured</span><span><span class="caution">!</span> revision or resolution caveat</span><span>⟲ point event; click or press Enter on any bar or header for source &amp; run</span></div>"##;

fn time_text_run(t: &TimeTextRun) -> String {
    let muted = if t.muted == Some(true) {
        " t-muted"
    } else {
        ""
    };
    let anchor = match t.anchor {
        Some(TextAnchor::Middle) => r#" text-anchor="middle""#,
        Some(TextAnchor::End) => r#" text-anchor="end""#,
        Some(TextAnchor::Start) | None => "",
    };
    let prefix = if t.caution_prefix == Some(true) {
        r#"<tspan class="caution">! </tspan>"#
    } else {
        ""
    };
    format!(
        r#"<text class="t-{}{muted}" x="{}" y="{}"{anchor}>{prefix}{}</text>"#,
        t.cls.as_str(),
        num(t.x),
        num(t.y),
        esc(&t.text)
    )
}

fn time_runs(runs: &[TimeTextRun]) -> String {
    runs.iter().map(time_text_run).collect()
}

fn bar_class(kind: TimeBarKind) -> &'static str {
    match kind {
        TimeBarKind::HeatLow => "heatLow",
        TimeBarKind::HeatMid => "heatMid",
        TimeBarKind::HeatHigh => "heatHigh",
        TimeBarKind::Unmeasured => "unmeasured",
        TimeBarKind::Missing => "missing",
    }
}

fn render_time_picture(g: &TimePictureGeometry) -> String {
    let hatch = r#"<pattern id="time-hatch" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="10" height="10" class="hatch-bg"/><line x1="0" y1="0" x2="0" y2="10" class="hatch-ln"/></pattern>"#;
    let grids: String = g
        .ticks
        .iter()
        .map(|t| {
            format!(
                r#"<line class="tgrid" x1="{x}" y1="{}" x2="{x}" y2="{}"/>"#,
                num(t.grid_top),
                num(t.grid_bottom),
                x = num(t.x)
            )
        })
        .collect();
    let mut group_bg = String::new();
    let mut group_fg = String::new();
    for group in &g.groups {
        let (background, foreground) = render_time_group(group);
        group_bg.push_str(&background);
        group_fg.push_str(&foreground);
    }
    let axis_y = g.groups.last().map_or(0.0, |x| x.frame.y)
        + g.groups.last().map_or(0.0, |x| x.frame.h)
        + 8.0;
    let axis_line = format!(
        r#"<line class="taxis" x1="{}" y1="{y}" x2="{}" y2="{y}"/>"#,
        num(g.plot_x),
        num(g.plot_x + g.plot_width),
        y = num(axis_y)
    );
    let tick_marks: String = g
        .ticks
        .iter()
        .map(|t| {
            format!(
                r#"<line class="taxis" x1="{x}" y1="{}" x2="{x}" y2="{}"/>{}"#,
                num(axis_y),
                num(axis_y + 5.0),
                or_empty(t.label.as_ref().map(time_text_run)),
                x = num(t.x)
            )
        })
        .collect();
    let axis_label = time_runs(&g.axis_label);
    let caption = or_empty(
        g.timings
            .caption
            .as_ref()
            .map(|c| format!(r#"<p class="hint">{}</p>"#, esc(c))),
    );
    let title = esc(&g.timings.title);
    let (width, height) = (num(g.width), num(g.height));
    format!(
        r#"<section class="picture time-section"><h2>{title}</h2>{caption}{TIME_LEGEND}<svg class="pic time-pic" width="{width}" height="{height}" viewBox="0 0 {width} {height}" role="group" aria-label="{title}"><defs>{hatch}</defs>{group_bg}{grids}{group_fg}{axis_line}{tick_marks}{axis_label}</svg></section>"#
    )
}

fn render_time_group(group: &TimeGroupGeometry) -> (String, String) {
    let mut tracks = String::new();
    for track in &group.tracks {
        let labels = time_runs(&track.label_lines);
        let bars: String = track
            .bars
            .iter()
            .map(|b| {
                let leader = or_empty(b.leader.map(|[from, to]| {
                    format!(
                        r#"<line class="tbar-leader" x1="{}" y1="{}" x2="{}" y2="{}"/>"#,
                        num(from.x),
                        num(from.y),
                        num(to.x),
                        num(to.y)
                    )
                }));
                format!(
                    r#"<g class="tbar {}" data-open="{}" tabindex="0" role="button" aria-label="{}"><rect class="tbar-r" x="{}" y="{}" width="{}" height="{}" rx="3"/>{leader}{}</g>"#,
                    bar_class(b.kind),
                    esc(&b.panel_id),
                    esc(&b.aria_label),
                    num(b.rect.x),
                    num(b.rect.y),
                    num(b.rect.w),
                    num(b.rect.h),
                    time_runs(&b.lines)
                )
            })
            .collect();
        let instants: String = track
            .instants
            .iter()
            .map(|i| {
                format!(
                    r#"<g class="tinst" data-open="{}" tabindex="0" role="button" aria-label="{}"><line class="tinst-ln" x1="{}" y1="{}" x2="{x}" y2="{}"/><circle class="tinst-hit" cx="{x}" cy="{}" r="8"/>{}</g>"#,
                    esc(&i.panel_id),
                    esc(&i.aria_label),
                    num(i.line_x),
                    num(i.line_top),
                    num(i.line_bottom),
                    num(i.point.y),
                    time_text_run(&i.text),
                    x = num(i.point.x)
                )
            })
            .collect();
        tracks.push_str(&format!(
            r#"<line class="tsep" x1="{}" y1="{y}" x2="{}" y2="{y}"/>{labels}{bars}{instants}"#,
            num(track.frame.x),
            num(track.frame.x + track.frame.w),
            y = num(track.frame.y)
        ));
    }
    let background = format!(
        r#"<rect class="tgroup" x="{}" y="{}" width="{}" height="{}" rx="6"/>"#,
        num(group.frame.x),
        num(group.frame.y),
        num(group.frame.w),
        num(group.frame.h)
    );
    let foreground = format!(
        r#"<g class="tlh" data-open="{}" tabindex="0" role="button" aria-label="{}: show source and run details"><rect class="hd" x="{}" y="{}" width="{}" height="{}"/>{}</g>{tracks}"#,
        esc(&group.side.panel_id),
        esc(&group.side.label),
        num(group.header.x),
        num(group.header.y),
        num(group.header.w),
        num(group.header.h),
        time_runs(&group.header_lines)
    );
    (background, foreground)
}
