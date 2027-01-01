//! What `render` refuses in an authored report. It needs text in the fields listed here: today's command stops on other values in them, on
//! every report or on some. The authored tree is checked once, before anything is drawn. `check`
//! accepts these values, as today's does.

use archlens_report_model::doc::{Raw, RawMap};

use crate::text_fields::{Also, refusal};

/// `[]` after a name is each entry of that list, `{}` each value of that mapping.
const FIELDS: &[(&str, Also)] = &[
    ("title", Also::NullOrEmptyList),
    ("lead", Also::Blank),
    ("note", Also::Blank),
    ("terms[].text", Also::Blank),
    ("types{}.label", Also::Null),
    ("lanes[].id", Also::Nothing),
    ("lanes[].label", Also::Null),
    ("lanes[].caption", Also::Blank),
    ("pictures[].id", Also::WholeNumber),
    ("pictures[].boxes[].id", Also::Nothing),
    ("pictures[].boxes[].title", Also::Null),
    ("pictures[].boxes[].sub", Also::Blank),
    ("pictures[].boxes[].inputs[].type", Also::Nothing),
    ("pictures[].boxes[].inputs[].sourceTag", Also::BlankOrList),
    ("pictures[].boxes[].inputs[].toTag", Also::BlankOrList),
    ("pictures[].boxes[].outputs[].type", Also::Nothing),
    ("pictures[].boxes[].outputs[].sourceTag", Also::BlankOrList),
    ("pictures[].boxes[].outputs[].toTag", Also::BlankOrList),
    ("pictures[].arrows[].id", Also::Nothing),
];

// @topic schema-validation
/// Why `render` cannot draw this report: the first field, in the order above, holding a value it
/// does not take.
pub fn render_refusal(root: &RawMap) -> Option<String> {
    // `check` reads an empty text as no terms; today's drawing needs the list
    if root.get("terms").and_then(Raw::as_str) == Some("") {
        return Some("terms must be a list, found an empty text; write [] or leave it out".into());
    }
    refusal(root, None, FIELDS).or_else(|| crate::sections::render_refusal(root))
}

#[cfg(test)]
mod tests {
    use super::render_refusal;
    use archlens_report_model::doc::parse_report_file;

    fn refusal(yaml: &str) -> Option<String> {
        render_refusal(&parse_report_file(yaml).expect("parses").root)
    }

    #[test]
    fn a_value_that_is_not_text_is_refused_by_field_and_value() {
        assert_eq!(
            refusal("title: 2024").as_deref(),
            Some("title must be text, found the number 2024; put it in quotes")
        );
        assert_eq!(
            refusal("pictures: [{ id: p, arrows: [{ id: x }, { id: null, from: a, to: b }] }]")
                .as_deref(),
            Some(
                "pictures[0].arrows[1] (picture \"p\", from \"a\" to \"b\"): \
                 id must be text, found an empty value; give it as text"
            )
        );
        // what isn't text names nothing
        assert_eq!(
            refusal("pictures: [{ id: 3, arrows: [{ from: a, to: 7 }] }]").as_deref(),
            Some("pictures[0].arrows[0] (from \"a\"): id is missing; add it as text")
        );
        assert_eq!(
            refusal("lanes: [{ id: 1 }]").as_deref(),
            Some("lanes[0].id must be text, found the number 1; put it in quotes")
        );
        assert_eq!(
            refusal("types: { T: { label: true } }").as_deref(),
            Some("types.T.label must be text, found the boolean true; put it in quotes")
        );
    }

    #[test]
    fn a_box_without_an_id_is_refused_by_picture_and_title_or_position() {
        assert_eq!(
            refusal("pictures: [{ id: p, boxes: [{ id: a }, { title: Store }] }]").as_deref(),
            Some(
                "pictures[0].boxes[1] (picture \"p\", box titled \"Store\"): \
                 id is missing; add it as text"
            )
        );
        assert_eq!(
            refusal("pictures: [{ id: p, boxes: [{}] }]").as_deref(),
            Some("pictures[0].boxes[0] (picture \"p\"): id is missing; add it as text")
        );
    }

    #[test]
    fn the_values_today_always_draws_stay_allowed() {
        for allowed in [
            "title: null",
            "title: []",
            "lead: 0",
            "note: false",
            "lanes: [{ label: null }]",
            "pictures: [{ id: 3, boxes: [{ id: b, sub: null, inputs: [{ sourceTag: [a] }] }] }]",
            "crates: { edges: [{ caption: 1.5 }], crates: [{ caption: [] }] }",
            // never stops today, so no rule
            "timings: { title: 2024, base: { run: -1 }, head: { run: true } }",
        ] {
            assert_eq!(refusal(allowed), None, "{allowed}");
        }
        for refused in [
            "lead: 1",
            "timings: { base: { run: [] } }",
            "timings: { head: { run: { a: 1 } } }",
            "terms: ''",
            "lanes: [{ label: 0 }]",
            "pictures: [{ id: 1.5 }]",
            "crates: { edges: [{ caption: [] }] }",
        ] {
            assert!(refusal(refused).is_some(), "{refused}");
        }
    }
}
