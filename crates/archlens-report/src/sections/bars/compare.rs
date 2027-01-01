use archlens_core::js::number_to_string;
use archlens_query::QueryResult;
use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::model::{
    BarCompare, BarCompareKind, BarCompareValue, BarHighlight, BarRow, bar_ms_compare_decimals,
    bar_share_highlight_decimals, format_bar_ms, format_bar_share_pct,
};
use serde_json::Value;

use crate::checker::{Checker, keys::Kind};

const COMPARE_KEYS: Kind = Kind::Section {
    captions: &["label", "partLabel", "restLabel"],
    fields: &["value", "total", "unit"],
    forbidden: None,
};

pub(super) fn non_empty_str<'a>(map: &'a RawMap, key: &str) -> Option<&'a str> {
    map.get(key)
        .and_then(Raw::as_str)
        .filter(|value| !value.trim().is_empty())
}

fn attr_ends_with_unit(attr: &str, suffix: &str) -> bool {
    let field = attr.rsplit('.').next().unwrap_or(attr);
    field
        .strip_suffix(suffix)
        .and_then(|prefix| prefix.chars().last())
        .is_some_and(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit())
}

fn attr_time_suffix(attr: &str) -> Option<&'static str> {
    if attr_ends_with_unit(attr, "Us") {
        Some("Us")
    } else if attr_ends_with_unit(attr, "Ms") {
        Some("Ms")
    } else {
        None
    }
}

pub(super) fn divisor_for_unit(attr: &str, unit: &str) -> f64 {
    let unit = unit.trim();
    match attr_time_suffix(attr) {
        Some("Us") => match unit {
            "ms" => 1000.0,
            "s" => 1_000_000.0,
            _ => 1.0,
        },
        Some("Ms") => match unit {
            "s" => 1000.0,
            _ => 1.0,
        },
        _ => 1.0,
    }
}

pub(super) fn parse_compare(checker: &mut Checker<'_>, raw: &Raw) -> Option<BarCompare> {
    let Some(map) = raw.as_map() else {
        checker.failed("barPicture.compare", "barPicture.compare must be a mapping");
        return None;
    };
    checker.keys_map(COMPARE_KEYS, map, "barPicture.compare");
    checker.captions_of_map(COMPARE_KEYS, map, Some("head"), "barPicture.compare");
    let Some(value) = non_empty_str(map, "value") else {
        checker.failed(
            "barPicture.compare",
            "barPicture.compare.value must name a measured attribute",
        );
        return None;
    };
    let total = if map.get("total").is_some() {
        let Some(total) = non_empty_str(map, "total") else {
            checker.failed(
                "barPicture.compare",
                "barPicture.compare.total must be a non-empty attribute name",
            );
            return None;
        };
        if attr_time_suffix(value) != attr_time_suffix(total) {
            checker.failed(
                "barPicture.compare",
                format!(
                    "barPicture.compare share attributes `{value}` and `{total}` have mismatched time units"
                ),
            );
            return None;
        }
        Some(total.to_string())
    } else {
        None
    };
    let kind = if total.is_some() {
        BarCompareKind::Share
    } else {
        BarCompareKind::Number
    };
    let unit = if map.get("unit").is_some() {
        let Some(unit) = non_empty_str(map, "unit") else {
            checker.failed(
                "barPicture.compare",
                "barPicture.compare.unit must be non-empty when set",
            );
            return None;
        };
        Some(unit.to_string())
    } else if kind == BarCompareKind::Number {
        checker.failed(
            "barPicture.compare",
            "barPicture.compare.unit is required when compare.total is not set",
        );
        return None;
    } else {
        None
    };
    let part_label = non_empty_str(map, "partLabel").map(str::to_string);
    let rest_label = non_empty_str(map, "restLabel").map(str::to_string);
    if kind == BarCompareKind::Number && (part_label.is_some() || rest_label.is_some()) {
        checker.failed(
            "barPicture.compare",
            "barPicture.compare.partLabel and restLabel apply only to share bars (set compare.total)",
        );
        return None;
    }
    Some(BarCompare {
        kind,
        value: value.to_string(),
        total,
        unit,
        label: non_empty_str(map, "label").map(str::to_string),
        part_label,
        rest_label,
    })
}

pub(super) fn parse_highlight(
    checker: &mut Checker<'_>,
    raw: &Raw,
    compare: Option<&BarCompare>,
) -> Option<BarHighlight> {
    let highlight = match raw.as_str() {
        Some("lowest-share") => BarHighlight::LowestShare,
        Some("lowest-compare") => BarHighlight::LowestCompare,
        _ => {
            checker.failed(
                "barPicture.highlight",
                "barPicture.highlight must be \"lowest-share\" or \"lowest-compare\"",
            );
            return None;
        }
    };
    match (highlight, compare) {
        (BarHighlight::LowestShare, Some(c)) if c.kind == BarCompareKind::Share => Some(highlight),
        (BarHighlight::LowestShare, _) => {
            checker.failed(
                "barPicture.highlight",
                "barPicture.highlight \"lowest-share\" requires a share compare (set compare.total)",
            );
            None
        }
        (BarHighlight::LowestCompare, Some(_)) => Some(highlight),
        (BarHighlight::LowestCompare, None) => {
            checker.failed(
                "barPicture.highlight",
                "barPicture.highlight \"lowest-compare\" requires barPicture.compare",
            );
            None
        }
    }
}

pub(super) fn validate_compare_rows(
    checker: &mut Checker<'_>,
    result: &QueryResult,
    primary_value: &str,
    compare: &BarCompare,
) -> bool {
    let mut has_compare = false;
    for item in &result.items {
        let Some(attrs) = item.attrs.as_ref() else {
            continue;
        };
        let has_primary = attrs
            .get(primary_value)
            .and_then(Value::as_f64)
            .is_some_and(f64::is_finite);
        if !has_primary {
            continue;
        }
        match compare.kind {
            BarCompareKind::Number => {
                if let Some(val) = attrs
                    .get(&compare.value)
                    .and_then(Value::as_f64)
                    .filter(|n| n.is_finite())
                {
                    if val < 0.0 {
                        checker.failed(
                            "barPicture.compare",
                            format!(
                                "Negative compare value for {}: {}={val} cannot be drawn on a 0..max bar scale.",
                                item.id, compare.value
                            ),
                        );
                        return false;
                    }
                    has_compare = true;
                }
            }
            BarCompareKind::Share => {
                let total_key = compare.total.as_deref().expect("share total key");
                let ran = attrs
                    .get(&compare.value)
                    .and_then(Value::as_f64)
                    .filter(|n| n.is_finite());
                let total = attrs
                    .get(total_key)
                    .and_then(Value::as_f64)
                    .filter(|n| n.is_finite());
                if let (Some(ran), Some(total)) = (ran, total) {
                    if ran < 0.0 || total < 0.0 || ran > total {
                        checker.failed(
                            "barPicture.compare",
                            format!(
                                "Invalid share for {}: {}={} exceeds or contradicts {}={}.",
                                item.id, compare.value, ran, total_key, total
                            ),
                        );
                        return false;
                    }
                    if total > 0.0 {
                        has_compare = true;
                    }
                }
            }
        }
    }
    if !result.items.is_empty() && !has_compare && result.unmeasured.is_empty() {
        checker.failed(
            "barPicture.compare",
            format!("No query item has a finite `{}` value.", compare.value),
        );
        return false;
    }
    true
}

pub(super) fn resolve_compare_value(
    attrs: Option<&Value>,
    compare: &BarCompare,
    divisor: f64,
) -> BarCompareValue {
    let Some(attrs) = attrs else {
        return BarCompareValue::NotMeasured;
    };
    match compare.kind {
        BarCompareKind::Number => attrs
            .get(&compare.value)
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite())
            .map_or(BarCompareValue::NotMeasured, |v| BarCompareValue::Number {
                value: v / divisor,
            }),
        BarCompareKind::Share => {
            let total_key = compare.total.as_deref().unwrap_or_default();
            let ran = attrs
                .get(&compare.value)
                .and_then(Value::as_f64)
                .filter(|n| n.is_finite());
            let total = attrs
                .get(total_key)
                .and_then(Value::as_f64)
                .filter(|n| n.is_finite());
            match (ran, total) {
                (Some(ran), Some(total)) if total > 0.0 && (0.0..=total).contains(&ran) => {
                    let raw_rem = (total - ran).max(0.0);
                    BarCompareValue::Share {
                        value: ran / divisor,
                        total: total / divisor,
                        share: ran / total,
                        remainder: raw_rem / divisor,
                    }
                }
                _ => BarCompareValue::NotMeasured,
            }
        }
    }
}

pub(super) fn apply_highlight(
    rows: &mut [BarRow],
    compare: Option<&BarCompare>,
    highlight: Option<BarHighlight>,
) {
    let (Some(compare), Some(highlight)) = (compare, highlight) else {
        return;
    };
    match (highlight, compare.kind) {
        (BarHighlight::LowestShare | BarHighlight::LowestCompare, BarCompareKind::Share) => {
            let measured: Vec<(usize, f64, f64)> = rows
                .iter()
                .enumerate()
                .filter_map(|(i, row)| match row.compare {
                    Some(BarCompareValue::Share { value, total, .. }) => Some((i, value, total)),
                    _ => None,
                })
                .collect();
            if measured.len() < 2 {
                return;
            }
            let min = *measured
                .iter()
                .min_by(|a, b| (a.1 * b.2).total_cmp(&(b.1 * a.2)))
                .expect("non-empty");
            let max = *measured
                .iter()
                .max_by(|a, b| (a.1 * b.2).total_cmp(&(b.1 * a.2)))
                .expect("non-empty");
            if min.1 * max.2 >= max.1 * min.2 {
                return;
            }
            let decimals = bar_share_highlight_decimals(rows, Some(highlight));
            let pct_text = format_bar_share_pct(min.1, min.2, decimals);
            for (idx, value, total) in measured {
                if (value * min.2 - min.1 * total).abs() <= f64::EPSILON * (value * min.2).max(1.0)
                {
                    rows[idx].highlight = Some(format!("Lowest share: {pct_text}"));
                }
            }
        }
        (BarHighlight::LowestCompare, BarCompareKind::Number) => {
            let measured: Vec<(usize, f64)> = rows
                .iter()
                .enumerate()
                .filter_map(|(i, row)| match row.compare {
                    Some(BarCompareValue::Number { value }) => Some((i, value)),
                    _ => None,
                })
                .collect();
            if measured.len() < 2 {
                return;
            }
            let min = measured
                .iter()
                .map(|&(_, v)| v)
                .fold(f64::INFINITY, f64::min);
            let max = measured
                .iter()
                .map(|&(_, v)| v)
                .fold(f64::NEG_INFINITY, f64::max);
            if min >= max {
                return;
            }
            let unit = compare.unit.as_deref().unwrap_or("");
            let formatted = if unit.trim() == "ms" {
                let decimals = bar_ms_compare_decimals(rows, Some(compare), Some(highlight));
                format_bar_ms(min, decimals)
            } else {
                format!("{} {unit}", number_to_string(min))
            };
            let tag = format!("Lowest: {formatted}");
            for (idx, value) in measured {
                if value == min {
                    rows[idx].highlight = Some(tag.clone());
                }
            }
        }
        (BarHighlight::LowestShare, BarCompareKind::Number) => {}
    }
}
