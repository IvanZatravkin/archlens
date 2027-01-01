//! Accepted values and field paths for report text validation.

use archlens_report_model::doc::{Raw, RawMap};

/// What a field takes besides text: the values today's command draws on every report.
#[derive(Clone, Copy)]
pub(crate) enum Also {
    Nothing,
    Null,
    NullOrEmptyList,
    /// `null`, `0` and `false`, which today skips like an absent caption.
    Blank,
    BlankOrList,
    WholeNumber,
    /// Anything but a list or a mapping.
    Scalar,
}

impl Also {
    fn takes(self, value: &Raw) -> bool {
        let blank = matches!(value, Raw::Null | Raw::Bool(false)) || value.as_num() == Some(0.0);
        match self {
            Also::Nothing => false,
            Also::Null => *value == Raw::Null,
            Also::NullOrEmptyList => {
                *value == Raw::Null || value.as_list().is_some_and(|list| list.items.is_empty())
            }
            Also::Blank => blank,
            Also::BlankOrList => blank || value.as_list().is_some(),
            Also::WholeNumber => value.as_num().is_some_and(|number| number.fract() == 0.0),
            Also::Scalar => !matches!(value, Raw::List(_) | Raw::Map(_)),
        }
    }
}

/// Fields today's `render` also stops without, on every report or on some.
const REQUIRED: [&str; 3] = [
    "pictures[].id",
    "pictures[].boxes[].id",
    "pictures[].arrows[].id",
];

pub(crate) fn refusal(
    root: &RawMap,
    section: Option<&str>,
    fields: &[(&str, Also)],
) -> Option<String> {
    fields.iter().find_map(|&(path, also)| {
        let field = Field {
            also,
            required: section.is_none() && REQUIRED.contains(&path),
        };
        let steps: Vec<&str> = path.split('.').collect();
        field.refused(
            root,
            &steps,
            Place {
                field: section.unwrap_or_default().into(),
                ..Place::default()
            },
        )
    })
}

/// Where the walk is: the path so far, and below its last list entry what names that entry for the
/// author, who can't find `arrows[7]` by counting.
#[derive(Clone, Default)]
struct Place {
    entry: String,
    names: Vec<String>,
    field: String,
}

impl Place {
    fn path(&self) -> String {
        match (self.entry.as_str(), self.field.as_str()) {
            ("", field) => field.to_owned(),
            (entry, "") => entry.to_owned(),
            (entry, field) => format!("{entry}.{field}"),
        }
    }

    fn below(&self, key: &str) -> Place {
        let mut place = self.clone();
        if !place.field.is_empty() {
            place.field.push('.');
        }
        place.field.push_str(key);
        place
    }

    /// Entry `index` of the list this place is at. An arrow is named by its ends, anything else by
    /// its id, and a box without one by its title; what isn't text is left out.
    fn entry(&self, list: &str, index: usize, value: &Raw) -> Place {
        let mut names = self.names.clone();
        let ends: Vec<String> = ["from", "to"]
            .iter()
            .filter_map(|&end| Some(format!("{end} \"{}\"", text(value, end)?)))
            .collect();
        if !ends.is_empty() {
            names.push(ends.join(" "));
        } else if let Some(id) = text(value, "id") {
            let noun = if list == "boxes" {
                "box"
            } else {
                list.trim_end_matches('s')
            };
            names.push(format!("{noun} \"{id}\""));
        } else if list == "boxes"
            && let Some(title) = text(value, "title")
        {
            names.push(format!("box titled \"{title}\""));
        }
        Place {
            entry: format!("{}[{index}]", self.path()),
            names,
            field: String::new(),
        }
    }

    fn subject(&self) -> String {
        if self.names.is_empty() {
            return self.path();
        }
        let names = self.names.join(", ");
        format!("{} ({names}): {}", self.entry, self.field)
    }
}

/// The text a mapping holds under `key`.
fn text<'a>(value: &'a Raw, key: &str) -> Option<&'a str> {
    value.as_map()?.get(key)?.as_str()
}

#[derive(Clone, Copy)]
struct Field {
    also: Also,
    required: bool,
}

impl Field {
    fn refused(self, map: &RawMap, steps: &[&str], place: Place) -> Option<String> {
        let (step, rest) = steps.split_first()?;
        let name = step.trim_end_matches(['[', ']', '{', '}']);
        let place = place.below(name);
        let Some(value) = map.get(name) else {
            return (self.required && rest.is_empty())
                .then(|| format!("{} is missing; add it as text", place.subject()));
        };
        let below = |value: &Raw, place: Place| self.refused(value.as_map()?, rest, place);
        if step.ends_with("[]") {
            let mut entries = value.as_list()?.items.iter().enumerate();
            return entries.find_map(|(i, entry)| below(entry, place.entry(name, i, entry)));
        }
        if step.ends_with("{}") {
            return value
                .as_map()?
                .iter()
                .find_map(|(key, entry)| below(entry, place.below(key)));
        }
        if !rest.is_empty() {
            return below(value, place);
        }
        if value.as_str().is_some() || self.also.takes(value) {
            return None;
        }
        let found = match value {
            Raw::Null => "an empty value; give it as text".to_owned(),
            Raw::Bool(flag) => format!("the boolean {flag}; put it in quotes"),
            Raw::Num(number) => format!("the number {number}; put it in quotes"),
            Raw::List(_) => "a list; write it as text".to_owned(),
            Raw::Map(_) | Raw::Str(_) => "a mapping; write it as text".to_owned(),
        };
        Some(format!("{} must be text, found {found}", place.subject()))
    }
}
