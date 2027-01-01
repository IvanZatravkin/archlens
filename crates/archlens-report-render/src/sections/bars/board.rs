use super::format::{
    LinearScale, compare_ms_decimals, format_number, format_share_pct, format_share_sub,
    formatted_compare_text, formatted_value, has_named_rows, linear_scale, share_decimals,
};
use archlens_core::js::encode_uri_component;
use archlens_drawing::escape_xml as esc;
use archlens_report_model::model::{BarCompare, BarCompareKind, BarCompareValue, BarRow};
use archlens_report_model::sections::Bars as Model;

fn scale_html(scale: &LinearScale, class: &str) -> String {
    let ticks: String = scale
        .ticks
        .iter()
        .map(|(pct, text)| {
            if *pct <= 0.01 {
                format!(r#"<span class="at0">{}</span>"#, esc(text))
            } else if *pct >= 99.99 {
                format!(r#"<span class="at100">{}</span>"#, esc(text))
            } else {
                format!(r#"<span style="left:{pct:.2}%">{}</span>"#, esc(text))
            }
        })
        .collect();
    format!(
        r#"<div class="qb-scale-row {class}"><div class="qb-scale" aria-hidden="true">{ticks}</div><div></div></div>"#
    )
}

fn share_scale_html() -> &'static str {
    r#"<div class="qb-scale-row qb-scale-compare"><div class="qb-scale" aria-hidden="true"><span class="at0">0</span><span style="left:50%">50</span><span class="at100">100 %</span></div><div></div></div>"#
}

fn interior_ticks_html(scale: &LinearScale) -> String {
    scale
        .ticks
        .iter()
        .filter(|(pct, _)| *pct > 0.01 && *pct < 99.99)
        .map(|(pct, _)| format!(r#"<span class="qb-tick-line" style="left:{pct:.2}%"></span>"#))
        .collect()
}

fn contains_unit_word(label: &str, unit: &str) -> bool {
    let unit = unit.to_lowercase();
    label
        .split(|c: char| !c.is_alphanumeric() && c != '%')
        .any(|word| word.to_lowercase() == unit)
}

fn legend_item_label(label: &str, unit: &str) -> String {
    let unit = unit.trim();
    if unit.is_empty() || unit.len() > 12 || contains_unit_word(label, unit) {
        label.to_string()
    } else {
        format!("{label} ({unit})")
    }
}

fn legend_html(picture: &Model, primary_label: &str) -> String {
    let Some(compare) = picture.compare.as_ref() else {
        return String::new();
    };
    let first = legend_item_label(primary_label, &picture.unit);
    let rest = match compare.kind {
        BarCompareKind::Share => {
            let part = compare
                .part_label
                .as_deref()
                .or(compare.label.as_deref())
                .unwrap_or("Ran");
            let uncov = compare.rest_label.as_deref().unwrap_or("Remainder");
            format!(
                r#"<span class="qb-legend-item"><span class="qb-sw qb-sw-compare"></span>{}</span><span class="qb-legend-item"><span class="qb-sw qb-sw-rest"></span>{}</span>"#,
                esc(part),
                esc(uncov)
            )
        }
        BarCompareKind::Number => {
            let label = compare.label.as_deref().unwrap_or(&compare.value);
            let text = legend_item_label(label, compare.unit.as_deref().unwrap_or(""));
            format!(
                r#"<span class="qb-legend-item"><span class="qb-sw qb-sw-compare"></span>{}</span>"#,
                esc(&text)
            )
        }
    };
    format!(
        r#"<div class="qb-legend" aria-label="Chart legend"><span class="qb-legend-item"><span class="qb-sw qb-sw-primary"></span>{}</span>{rest}</div>"#,
        esc(&first)
    )
}

fn identity_cell_html(row: &BarRow, aria: &str) -> String {
    let href = encode_uri_component(&row.file);
    let tag = row
        .highlight
        .as_deref()
        .map(|h| format!(r#"<span class="qb-tag">{}</span>"#, esc(h)))
        .unwrap_or_default();
    let (primary_name, sub_loc) = match &row.name {
        Some(name) => {
            let loc = match row.line {
                Some(line) => format!("{}:{line}", row.file),
                None => row.file.clone(),
            };
            (name.as_str(), Some(loc))
        }
        None => match row.file.rsplit_once('/') {
            Some((dir, file)) => (file, Some(format!("{dir}/"))),
            None => (row.file.as_str(), None),
        },
    };
    let loc_html = sub_loc
        .map(|loc| format!(r#"<div class="qb-loc">{}</div>"#, esc(&loc)))
        .unwrap_or_default();
    format!(
        r#"<div class="qb-id-cell"><a class="qb-link" href="diffs.html#{href}" target="_blank" aria-label="{}"><div class="qb-name-line"><span class="qb-name">{}</span>{tag}</div>{loc_html}</a></div>"#,
        esc(aria),
        esc(primary_name)
    )
}

fn primary_metric_html(
    row: &BarRow,
    unit: &str,
    label: &str,
    scale: &LinearScale,
    ticks: &str,
    metric_class: &str,
) -> String {
    let pct = if row.value == 0.0 || scale.max <= 0.0 {
        0.0
    } else {
        (row.value.abs() / scale.max * 100.0).clamp(1.5, 100.0)
    };
    let val_text = formatted_value(row, unit);
    format!(
        r#"<div class="qb-metric {metric_class}"><span class="qb-m-lbl">{}</span><div class="qb-track" aria-hidden="true">{ticks}<div class="qb-bar qb-bar-primary" style="width:{pct:.2}%"></div></div><span class="qb-val qb-val-primary">{}</span></div>"#,
        esc(label),
        esc(&val_text)
    )
}

fn compare_metric_html(
    row: &BarRow,
    compare: &BarCompare,
    label: &str,
    scale: Option<&LinearScale>,
    ticks: &str,
    pct_decimals: usize,
    ms_decimals: usize,
) -> String {
    match row.compare.as_ref() {
        None | Some(BarCompareValue::NotMeasured) => {
            let track = if compare.kind == BarCompareKind::Share {
                r#"<div class="qb-cov-track qb-missing" aria-hidden="true"></div>"#
            } else {
                r#"<div class="qb-track" aria-hidden="true"><div class="qb-bar qb-missing"></div></div>"#
            };
            format!(
                r#"<div class="qb-metric qb-metric-compare"><span class="qb-m-lbl">{}</span>{track}<span class="qb-val qb-missing">not measured</span></div>"#,
                esc(label)
            )
        }
        Some(BarCompareValue::Share {
            value,
            total,
            share,
            remainder,
        }) => {
            let clamped = (share * 100.0).clamp(0.0, 100.0);
            let rest_html = if *remainder > 0.0 {
                let full_cls = if *value <= 0.0 {
                    " qb-cov-rest-full"
                } else {
                    ""
                };
                format!(r#"<div class="qb-cov-rest{full_cls}"></div>"#)
            } else {
                String::new()
            };
            let pct_text = format_share_pct(*value, *total, pct_decimals);
            let sub_text = format_share_sub(*value, *total, *remainder, compare);
            format!(
                r#"<div class="qb-metric qb-metric-compare"><span class="qb-m-lbl">{}</span><div class="qb-cov-track" aria-hidden="true"><div class="qb-cov-ran" style="width:{clamped:.2}%"></div>{rest_html}</div><div class="qb-cov-val"><span class="qb-cov-pct">{}</span><span class="qb-cov-sub">{}</span></div></div>"#,
                esc(label),
                esc(&pct_text),
                esc(&sub_text)
            )
        }
        Some(BarCompareValue::Number { value }) => {
            let max = scale.map_or(1.0, |s| s.max);
            let pct = if *value == 0.0 || max <= 0.0 {
                0.0
            } else {
                (value.abs() / max * 100.0).clamp(1.5, 100.0)
            };
            let val_text =
                format_number(*value, compare.unit.as_deref().unwrap_or(""), ms_decimals);
            format!(
                r#"<div class="qb-metric qb-metric-compare"><span class="qb-m-lbl">{}</span><div class="qb-track" aria-hidden="true">{ticks}<div class="qb-bar qb-bar-compare" style="width:{pct:.2}%"></div></div><span class="qb-val qb-val-compare">{}</span></div>"#,
                esc(label),
                esc(&val_text)
            )
        }
    }
}

pub(super) fn board_html(picture: &Model) -> String {
    let primary_label = picture.label.as_deref().unwrap_or(&picture.value);
    let row_col_label = picture.row_label.as_deref().unwrap_or_else(|| {
        if has_named_rows(picture) {
            "Function"
        } else {
            "File"
        }
    });
    let wide_primary = picture.unit.len() > 8
        || picture
            .rows
            .iter()
            .any(|row| row.later_commits.is_some() || row.current_lines.is_some());
    let (scale_cls, metric_cls) = if wide_primary {
        ("qb-scale-wide", "qb-metric-wide")
    } else {
        ("qb-scale-primary", "qb-metric-primary")
    };
    let primary_max = picture
        .rows
        .iter()
        .map(|row| row.value.abs())
        .fold(0.0_f64, f64::max);
    let primary_scale = linear_scale(primary_max, &picture.unit);
    let primary_ticks = interior_ticks_html(&primary_scale);

    let compare_scale = picture.compare.as_ref().and_then(|c| {
        if c.kind != BarCompareKind::Number {
            return None;
        }
        let max = picture
            .rows
            .iter()
            .filter_map(|r| match r.compare {
                Some(BarCompareValue::Number { value }) => Some(value.abs()),
                _ => None,
            })
            .fold(0.0_f64, f64::max);
        Some(linear_scale(max, c.unit.as_deref().unwrap_or("")))
    });
    let compare_ticks = compare_scale
        .as_ref()
        .map(interior_ticks_html)
        .unwrap_or_default();

    let compare_head = picture.compare.as_ref().map_or_else(String::new, |c| {
        let label = c.label.as_deref().unwrap_or(&c.value);
        let scale = match c.kind {
            BarCompareKind::Share => share_scale_html().to_string(),
            BarCompareKind::Number => scale_html(
                compare_scale.as_ref().expect("compare scale"),
                "qb-scale-compare",
            ),
        };
        format!(
            r#"<div><div class="qb-col-title">{}</div>{scale}</div>"#,
            esc(label)
        )
    });

    let pct_decimals = share_decimals(picture);
    let ms_decimals = compare_ms_decimals(picture);
    let rows_html: String = picture
        .rows
        .iter()
        .map(|row| {
            let primary_text = formatted_value(row, &picture.unit);
            let aria = match (&picture.compare, &row.compare) {
                (Some(c), Some(cv)) => {
                    format!(
                        "{}: {primary_text}; {}",
                        row.label,
                        formatted_compare_text(picture, cv, c)
                    )
                }
                _ => format!("{}: {primary_text}", row.label),
            };
            let hl_cls = if row.highlight.is_some() {
                " qb-highlight"
            } else {
                ""
            };
            let id_cell = identity_cell_html(row, &aria);
            let primary_cell = primary_metric_html(
                row,
                &picture.unit,
                primary_label,
                &primary_scale,
                &primary_ticks,
                metric_cls,
            );
            let compare_cell = picture.compare.as_ref().map_or_else(String::new, |c| {
                let lbl = c.label.as_deref().unwrap_or(&c.value);
                compare_metric_html(
                    row,
                    c,
                    lbl,
                    compare_scale.as_ref(),
                    &compare_ticks,
                    pct_decimals,
                    ms_decimals,
                )
            });
            format!(r#"<div class="qb-row{hl_cls}" role="row">{id_cell}{primary_cell}{compare_cell}</div>"#)
        })
        .collect();

    let board_cls = if picture.compare.is_some() {
        "qb-board qb-paired"
    } else {
        "qb-board qb-single"
    };
    let legend = legend_html(picture, primary_label);
    format!(
        r#"{legend}<div class="{board_cls}" role="table" aria-label="{} ranked query bars"><div class="qb-head" role="row"><div class="qb-col-title">{}</div><div><div class="qb-col-title">{}</div>{}</div>{compare_head}</div>{rows_html}</div>"#,
        picture.rows.len(),
        esc(row_col_label),
        esc(primary_label),
        scale_html(&primary_scale, scale_cls),
    )
}
