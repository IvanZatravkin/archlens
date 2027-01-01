//! JavaScript's rules for authored values: how TypeScript compares, prints and lists a [`Raw`].
//! `None` is `undefined`.

use archlens_core::js;
use archlens_types::is_js_space;

use crate::doc::{Raw, RawMap, ReportFileError};

/// An optional string where JavaScript tests it for truth: absent and empty are the same.
pub fn truthy(value: &Option<String>) -> Option<&str> {
    value.as_deref().filter(|text| !text.is_empty())
}

/// An authored value where JavaScript tests it for truth.
pub fn raw_truthy(value: &Option<Raw>) -> Option<&Raw> {
    value.as_ref().filter(|v| v.truthy())
}

/// An optional value inside a template literal.
pub fn or_undefined(value: &Option<String>) -> &str {
    value.as_deref().unwrap_or("undefined")
}

/// `s.replace(/\s+/g, ' ').trim()`.
pub fn inline(text: &str) -> String {
    text.split(is_js_space)
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// `a === b`: lists and maps equal only themselves, and `NaN` equals nothing.
pub fn strict_eq(a: Option<&Raw>, b: Option<&Raw>) -> bool {
    match (a, b) {
        (Some(Raw::List(a)), Some(Raw::List(b))) => a.id == b.id,
        (Some(Raw::Map(a)), Some(Raw::Map(b))) => a.id == b.id,
        _ => a == b,
    }
}

/// The equality of `Set`, `Map` keys and `includes`: `===`, except that `NaN` equals `NaN`.
pub fn same_value_zero(a: Option<&Raw>, b: Option<&Raw>) -> bool {
    let nan = |value: Option<&Raw>| matches!(value, Some(Raw::Num(n)) if n.is_nan());
    strict_eq(a, b) || (nan(a) && nan(b))
}

/// `list.includes(value)`.
pub fn includes<'a>(list: impl IntoIterator<Item = Option<&'a Raw>>, value: Option<&Raw>) -> bool {
    list.into_iter().any(|item| same_value_zero(item, value))
}

/// `[...new Set(values)]`.
pub fn unique<'a>(values: impl IntoIterator<Item = Option<&'a Raw>>) -> Vec<Option<&'a Raw>> {
    let mut seen = Vec::new();
    for value in values {
        if !includes(seen.iter().copied(), value) {
            seen.push(value);
        }
    }
    seen
}

/// `${value}`.
pub fn js_string(value: Option<&Raw>) -> String {
    match value {
        None => "undefined".into(),
        Some(Raw::Null) => "null".into(),
        Some(Raw::Bool(value)) => value.to_string(),
        Some(Raw::Num(value)) => js::number_to_string(*value),
        Some(Raw::Str(value)) => value.clone(),
        Some(Raw::List(list)) => list
            .items
            .iter()
            .map(|item| js_string_or_empty(Some(item)))
            .collect::<Vec<_>>()
            .join(","),
        Some(Raw::Map(_)) => "[object Object]".into(),
    }
}

/// `String(value ?? '')`, which is also how `join` prints an item.
pub fn js_string_or_empty(value: Option<&Raw>) -> String {
    match value {
        None | Some(Raw::Null) => String::new(),
        value => js_string(value),
    }
}

/// `value.length`. `None` is `undefined`; a mapping has a length only if it authors a numeric one.
pub fn js_length(value: Option<&Raw>) -> Result<Option<f64>, ReportFileError> {
    Ok(match value {
        None | Some(Raw::Null) => return Err(unreadable(value, "length")),
        Some(Raw::Str(value)) => Some(js::utf16_len(value) as f64),
        Some(Raw::List(list)) => Some(list.items.len() as f64),
        Some(Raw::Map(map)) => map.get("length").and_then(Raw::as_num),
        Some(Raw::Bool(_) | Raw::Num(_)) => None,
    })
}

/// The error on reading a property of `null` or `undefined`.
pub fn unreadable(value: Option<&Raw>, property: &str) -> ReportFileError {
    let what = if value.is_none() { "undefined" } else { "null" };
    ReportFileError(format!(
        "Cannot read properties of {what} (reading '{property}')"
    ))
}

/// The error on calling a method that `value` does not have.
pub fn not_a_function(value: Option<&Raw>, expression: &str, method: &str) -> ReportFileError {
    match value {
        None | Some(Raw::Null) => unreadable(value, method),
        Some(_) => ReportFileError(format!("{expression}.{method} is not a function")),
    }
}

/// `(value ?? [])`, on which TypeScript calls `method`.
pub fn optional_list<'a>(
    value: Option<&'a Raw>,
    expression: &str,
    method: &str,
) -> Result<&'a [Raw], ReportFileError> {
    match value {
        None | Some(Raw::Null) => Ok(&[]),
        Some(Raw::List(list)) => Ok(&list.items),
        Some(_) => Err(not_a_function(value, expression, method)),
    }
}

/// `name.key`, on which TypeScript calls `method`; `map` is the value named `name`.
pub fn required_list<'a>(
    map: &'a RawMap,
    name: &str,
    key: &str,
    method: &str,
) -> Result<&'a [Raw], ReportFileError> {
    match map.get(key) {
        Some(Raw::List(list)) => Ok(&list.items),
        value => Err(not_a_function(value, &format!("{name}.{key}"), method)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::doc::parse_report_file;

    /// The items of the authored list `v`.
    fn items(yaml: &str) -> Vec<Raw> {
        let doc = parse_report_file(&format!("v: {yaml}")).expect("parses");
        doc.root
            .get("v")
            .and_then(Raw::as_list)
            .expect("list")
            .items
            .clone()
    }

    #[test]
    fn strict_and_same_value_zero_differ_only_on_nan() {
        let v = items("[.nan, .nan, ~, {}, {}, [], 1, '1', 0, -0.0]");
        let at = |i: usize| Some(&v[i]);
        assert!(!strict_eq(at(0), at(1)));
        assert!(same_value_zero(at(0), at(1)));
        for same in [strict_eq, same_value_zero] {
            assert!(!same(at(2), None));
            assert!(same(None, None));
            assert!(same(at(3), at(3)));
            assert!(!same(at(3), at(4)));
            assert!(same(at(5), at(5)));
            assert!(!same(at(6), at(7)));
            assert!(same(at(8), at(9)));
        }
        // A list or map equals itself even when it holds a NaN.
        for held in &items("[[.nan], {a: .nan}]") {
            assert!(strict_eq(Some(held), Some(held)));
        }
        assert!(includes(v.iter().map(Some), at(1)));
        assert!(!includes(v[2..3].iter().map(Some), None));
    }

    #[test]
    fn unique_keeps_the_first_of_each_value() {
        let v = items("[.nan, 1, '1', .nan, 0, -0.0]");
        let found: Vec<_> = unique(v.iter().map(Some))
            .into_iter()
            .map(js_string)
            .collect();
        assert_eq!(found, ["NaN", "1", "1", "0"]);
    }

    #[test]
    fn values_print_as_template_literals_do() {
        let v = items("[~, true, 1.0e+21, -0.0, .nan, x, [1, ~, [2, 3], {}], {}, []]");
        let found: Vec<_> = v.iter().map(|value| js_string(Some(value))).collect();
        assert_eq!(
            found,
            [
                "null",
                "true",
                "1e+21",
                "0",
                "NaN",
                "x",
                "1,,2,3,[object Object]",
                "[object Object]",
                ""
            ]
        );
        assert_eq!(js_string(None), "undefined");
        let v = items("[~, false, 0, '']");
        let found: Vec<_> = v
            .iter()
            .map(|value| js_string_or_empty(Some(value)))
            .collect();
        assert_eq!(found, ["", "false", "0", ""]);
        assert_eq!(js_string_or_empty(None), "");
    }

    #[test]
    fn length_counts_utf16_units_and_items() {
        let v = items("['a𝄞', [1, 2], 5, {}, { length: 7 }, true]");
        let found: Vec<_> = v
            .iter()
            .map(|value| js_length(Some(value)).expect("readable"))
            .collect();
        assert_eq!(found, [Some(3.0), Some(2.0), None, None, Some(7.0), None]);
        assert_eq!(
            js_length(None).expect_err("throws").0,
            "Cannot read properties of undefined (reading 'length')"
        );
    }

    #[test]
    fn lists_and_errors_are_those_of_typescript() {
        let doc = parse_report_file("{ n: ~, s: 3, l: [1] }").expect("parses");
        let root = &doc.root;
        let optional = |key| {
            optional_list(root.get(key), "(value ?? [])", "map")
                .map(<[Raw]>::len)
                .map_err(|error| error.0)
        };
        assert_eq!(
            (optional("gone"), optional("n"), optional("l")),
            (Ok(0), Ok(0), Ok(1))
        );
        assert_eq!(
            optional("s"),
            Err("(value ?? []).map is not a function".into())
        );
        let required = |key| {
            required_list(root, "spec", key, "find")
                .map(<[Raw]>::len)
                .map_err(|error| error.0)
        };
        assert_eq!(required("l"), Ok(1));
        assert_eq!(required("s"), Err("spec.s.find is not a function".into()));
        assert_eq!(
            required("n"),
            Err("Cannot read properties of null (reading 'find')".into())
        );
        assert_eq!(
            required("gone"),
            Err("Cannot read properties of undefined (reading 'find')".into())
        );
    }
}
