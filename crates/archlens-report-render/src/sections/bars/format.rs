use archlens_core::js::number_to_string;
use archlens_report_model::model::{
    BarCompare, BarCompareKind, BarCompareValue, BarPicture, BarRow, bar_ms_compare_decimals,
    bar_share_highlight_decimals, format_bar_ms, format_bar_share_pct,
};

#[derive(Clone, Debug)]
pub(super) struct LinearScale {
    pub(super) max: f64,
    pub(super) ticks: Vec<(f64, String)>,
}

pub(super) fn format_number(value: f64, unit: &str, ms_decimals: usize) -> String {
    let unit_trimmed = unit.trim();
    if unit_trimmed == "ms" {
        return format_bar_ms(value, ms_decimals);
    }
    if unit_trimmed.is_empty() {
        number_to_string(value)
    } else {
        format!("{} {unit}", number_to_string(value))
    }
}

pub(super) fn formatted_value(row: &BarRow, unit: &str) -> String {
    let suffix = row.later_commits.map_or_else(String::new, |count| {
        format!(
            " · {count} later commit{}",
            if count == 1 { "" } else { "s" }
        )
    });
    let current_lines = row
        .current_lines
        .map_or_else(String::new, |count| format!(" · {count} lines now"));
    format!(
        "{}{suffix}{current_lines}",
        format_number(row.value, unit, 1)
    )
}

pub(super) fn share_decimals(picture: &BarPicture) -> usize {
    bar_share_highlight_decimals(&picture.rows, picture.highlight)
}

pub(super) fn compare_ms_decimals(picture: &BarPicture) -> usize {
    bar_ms_compare_decimals(&picture.rows, picture.compare.as_ref(), picture.highlight)
}

pub(super) fn format_share_pct(value: f64, total: f64, decimals: usize) -> String {
    format_bar_share_pct(value, total, decimals)
}

fn unit_word(unit: &str, count: f64) -> String {
    let unit = unit.trim();
    if (count - 1.0).abs() < 1e-9
        && unit.len() > 2
        && unit.ends_with('s')
        && !unit.ends_with("ss")
        && unit != "ms"
        && unit != "us"
    {
        unit[..unit.len() - 1].to_string()
    } else {
        unit.to_string()
    }
}

pub(super) fn format_share_sub(
    value: f64,
    total: f64,
    remainder: f64,
    compare: &BarCompare,
) -> String {
    match compare.unit.as_deref() {
        Some(unit) => {
            let rest = compare
                .rest_label
                .as_deref()
                .unwrap_or("remaining")
                .to_lowercase();
            if unit.trim() == "ms" {
                format!("{} {rest}", format_bar_ms(remainder, 1))
            } else {
                let word = unit_word(unit, remainder);
                format!("{} {word} {rest}", number_to_string(remainder))
            }
        }
        None => format!("{} / {}", number_to_string(value), number_to_string(total)),
    }
}

pub(super) fn formatted_compare_text(
    picture: &BarPicture,
    value: &BarCompareValue,
    compare: &BarCompare,
) -> String {
    match value {
        BarCompareValue::NotMeasured => "not measured".to_string(),
        BarCompareValue::Number { value } => format_number(
            *value,
            compare.unit.as_deref().unwrap_or(""),
            compare_ms_decimals(picture),
        ),
        BarCompareValue::Share {
            value,
            total,
            remainder,
            ..
        } => {
            let pct = format_share_pct(*value, *total, share_decimals(picture));
            let sub = format_share_sub(*value, *total, *remainder, compare);
            let ratio = format!("{}/{}", number_to_string(*value), number_to_string(*total));
            if compare.unit.is_some() {
                format!("{pct} ({ratio}, {sub})")
            } else {
                format!("{pct} ({ratio})")
            }
        }
    }
}

pub(super) fn format_compare_spec(compare: &BarCompare) -> String {
    match compare.kind {
        BarCompareKind::Share => {
            let total = compare.total.as_deref().unwrap_or("");
            match compare.unit.as_deref() {
                Some(unit) => format!("{} / {total} (share, {unit})", compare.value),
                None => format!("{} / {total} (share)", compare.value),
            }
        }
        BarCompareKind::Number => format!(
            "{} ({})",
            compare.value,
            compare.unit.as_deref().unwrap_or("")
        ),
    }
}

pub(super) fn has_named_rows(picture: &BarPicture) -> bool {
    if !picture.rows.is_empty() {
        return picture.rows.iter().any(|row| row.name.is_some());
    }
    let Some(first) = picture.query["steps"].as_array().and_then(|s| s.first()) else {
        return true;
    };
    let file_step = first[0] == "repositoryFiles"
        || (first[0] == "extensions" && first[1]["kind"] == "git-history-by-file");
    !file_step
}

pub(super) fn default_hint(picture: &BarPicture) -> &'static str {
    let functions = has_named_rows(picture);
    match (picture.compare.is_some(), functions) {
        (true, true) => "Each row compares both selected values for one function.",
        (true, false) => "Each row compares both selected values for one file.",
        (false, true) => "Each bar shows the selected value for one function.",
        (false, false) => "Each bar shows the selected value for one file.",
    }
}

fn clean_tick_value(val: f64, step: f64) -> f64 {
    if val == 0.0 || step <= 0.0 {
        return 0.0;
    }
    let exp = step.log10().floor() as i32;
    if exp >= 0 {
        val.round()
    } else {
        let factor = 10_f64.powi(-exp + 1);
        (val * factor).round() / factor
    }
}

pub(super) fn linear_scale(max_val: f64, unit: &str) -> LinearScale {
    if !max_val.is_finite() || max_val <= 0.0 {
        let label = if unit.trim().is_empty() {
            "1".to_string()
        } else {
            format!("1 {unit}")
        };
        return LinearScale {
            max: 1.0,
            ticks: vec![(0.0, "0".to_string()), (100.0, label)],
        };
    }
    let mag = 10_f64.powf(max_val.log10().floor());
    let norm = max_val / mag;
    let (step, ceil_max) = if norm <= 1.2 {
        (0.5 * mag, 1.2 * mag)
    } else if norm <= 1.5 {
        (0.5 * mag, 1.5 * mag)
    } else if norm <= 2.0 {
        (1.0 * mag, 2.0 * mag)
    } else if norm <= 2.5 {
        (1.0 * mag, 2.5 * mag)
    } else if norm <= 3.0 {
        (1.0 * mag, 3.0 * mag)
    } else if norm <= 4.0 {
        (2.0 * mag, 4.0 * mag)
    } else if norm <= 5.0 {
        (2.0 * mag, 5.0 * mag)
    } else if norm <= 6.0 {
        (2.0 * mag, 6.0 * mag)
    } else if norm <= 8.0 {
        (4.0 * mag, 8.0 * mag)
    } else {
        (5.0 * mag, 10.0 * mag)
    };

    let count = ((ceil_max / step) + 1e-6).floor() as usize;
    let values: Vec<f64> = (0..=count)
        .map(|i| clean_tick_value((i as f64) * step, step))
        .collect();
    let last_idx = values.len().saturating_sub(1);
    let unit_trimmed = unit.trim();
    let ticks = values
        .into_iter()
        .enumerate()
        .map(|(i, val)| {
            let pct = (val / ceil_max * 100.0).clamp(0.0, 100.0);
            let mut text = number_to_string(val);
            if i == last_idx && !unit_trimmed.is_empty() && unit_trimmed.len() <= 12 {
                text.push(' ');
                text.push_str(unit_trimmed);
            }
            (pct, text)
        })
        .collect();
    LinearScale {
        max: ceil_max,
        ticks,
    }
}
