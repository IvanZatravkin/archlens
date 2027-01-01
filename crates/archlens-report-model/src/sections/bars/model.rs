use serde::{Deserialize, Serialize};
use serde_json::Value;

pub type Bars = BarPicture;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BarCompareKind {
    Number,
    Share,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BarHighlight {
    LowestShare,
    LowestCompare,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BarCompare {
    pub kind: BarCompareKind,
    pub value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub part_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rest_label: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum BarCompareValue {
    Number {
        value: f64,
    },
    Share {
        value: f64,
        total: f64,
        share: f64,
        remainder: f64,
    },
    NotMeasured,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BarPicture {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row_label: Option<String>,
    pub query: Value,
    pub value: String,
    pub unit: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compare: Option<BarCompare>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highlight: Option<BarHighlight>,
    pub rows: Vec<BarRow>,
    pub not_measured: Vec<String>,
    pub gaps: Vec<(String, usize)>,
    pub limits: Vec<String>,
    #[serde(skip)]
    pub unmeasured_files: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BarRow {
    pub file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    pub label: String,
    pub value: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compare: Option<BarCompareValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highlight: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub later_commits: Option<u64>,
    #[serde(skip)]
    pub current_lines: Option<usize>,
    #[serde(skip)]
    pub entity_id: Option<String>,
}

/// Formats a share percentage honestly: never prints `100 %` when `value < total` or `0 %` when
/// `value > 0`.
pub fn format_bar_share_pct(value: f64, total: f64, min_decimals: usize) -> String {
    if value <= 0.0 {
        return "0 %".to_string();
    }
    if value >= total {
        return "100 %".to_string();
    }
    let pct = (value / total) * 100.0;
    if min_decimals > 0 {
        let factor = 10_f64.powi(min_decimals as i32);
        let max_val = 100.0 - 1.0 / factor;
        let min_val = 1.0 / factor;
        let rounded = (pct * factor).round() / factor;
        let clamped = if rounded >= 100.0 {
            max_val
        } else if rounded <= 0.0 {
            min_val
        } else {
            rounded
        };
        return format!("{clamped:.prec$} %", prec = min_decimals);
    }
    let rounded = pct.round() as u64;
    if rounded == 100 {
        format!("{:.1} %", (pct * 10.0).floor() / 10.0)
    } else if rounded == 0 {
        format!("{:.1} %", (pct * 10.0).ceil() / 10.0)
    } else {
        format!("{rounded} %")
    }
}

/// Formats a millisecond value without rounding a positive measurement down to `0.0 ms`.
pub fn format_bar_ms(value: f64, min_decimals: usize) -> String {
    let min_decimals = min_decimals.max(1);
    if value == 0.0 {
        return format!("{:.prec$} ms", 0.0, prec = min_decimals);
    }
    let abs = value.abs();
    let mut prec = if min_decimals == 1 && (0.0005..0.05).contains(&abs) {
        3
    } else {
        min_decimals
    };
    while prec < 6 && abs < 0.5 * 10_f64.powi(-(prec as i32)) {
        prec += 1;
    }
    if abs < 0.5 * 10_f64.powi(-(prec as i32)) {
        format!("{} ms", archlens_core::js::number_to_string(value))
    } else {
        format!("{value:.prec$} ms")
    }
}

/// Extra decimal places needed so a highlighted lowest share never collides visually with a
/// strictly higher share in the same chart.
pub fn bar_share_highlight_decimals(rows: &[BarRow], highlight: Option<BarHighlight>) -> usize {
    if !matches!(
        highlight,
        Some(BarHighlight::LowestShare | BarHighlight::LowestCompare)
    ) {
        return 0;
    }
    let measured: Vec<(f64, f64)> = rows
        .iter()
        .filter_map(|row| match row.compare {
            Some(BarCompareValue::Share { value, total, .. }) => Some((value, total)),
            _ => None,
        })
        .collect();
    if measured.len() < 2 {
        return 0;
    }
    let min = *measured
        .iter()
        .min_by(|a, b| (a.0 * b.1).total_cmp(&(b.0 * a.1)))
        .expect("non-empty");
    let mut decimals = 0;
    while decimals < 4 {
        let min_str = format_bar_share_pct(min.0, min.1, decimals);
        let collides = measured.iter().any(|&(v, t)| {
            v * min.1 > min.0 * t && format_bar_share_pct(v, t, decimals) == min_str
        });
        if !collides {
            break;
        }
        decimals += 1;
    }
    decimals
}

/// Decimal places needed so a highlighted lowest `ms` compare value never collides visually with a
/// strictly higher `ms` value in the same chart.
pub fn bar_ms_compare_decimals(
    rows: &[BarRow],
    compare: Option<&BarCompare>,
    highlight: Option<BarHighlight>,
) -> usize {
    let Some(compare) = compare else {
        return 1;
    };
    if compare.kind != BarCompareKind::Number
        || compare.unit.as_deref().map(str::trim) != Some("ms")
        || highlight != Some(BarHighlight::LowestCompare)
    {
        return 1;
    }
    let measured: Vec<f64> = rows
        .iter()
        .filter_map(|row| match row.compare {
            Some(BarCompareValue::Number { value }) => Some(value),
            _ => None,
        })
        .collect();
    if measured.len() < 2 {
        return 1;
    }
    let min = measured.iter().copied().fold(f64::INFINITY, f64::min);
    let mut decimals = 1;
    while decimals < 4 {
        let min_str = format_bar_ms(min, decimals);
        let collides = measured
            .iter()
            .any(|&v| v > min && format_bar_ms(v, decimals) == min_str);
        if !collides {
            break;
        }
        decimals += 1;
    }
    decimals
}

pub(in crate::sections) use crate::sections::empty_art as attach_art;
