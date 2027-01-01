use archlens_core::js;

use archlens_report_model::doc::{NodeId, Raw, RawMap, ReportDocument, ReportFileError};
use archlens_report_model::js_raw::{
    includes, js_length, js_string, not_a_function, optional_list, unreadable,
};
use archlens_report_model::text_scan::{string, units};

// @topic report-claim-checking
/// `port` is the authored port map: its `id`, else a slug of its `name`.
pub fn normalize_port_id(port: &RawMap) -> Result<String, ReportFileError> {
    let id = js::js_trim(port.get("id").and_then(Raw::as_str).unwrap_or_default());
    if !id.is_empty() {
        return Ok(id.to_string());
    }
    let name = port.get("name");
    let name = name
        .and_then(Raw::as_str)
        .ok_or_else(|| not_a_function(name, "port.name", "trim"))?;
    let slug = js::to_lower_case(js::js_trim(name))
        .split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit()))
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    Ok(if slug.is_empty() {
        "port".to_string()
    } else {
        slug
    })
}

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EndpointProblem {
    pub what: String,
    pub message: String,
}

#[derive(Debug, PartialEq)]
pub(super) enum Split {
    Keep,
    Port { owner: Raw, port: String },
    Problem(String),
}

/// Splits `box.port` against the boxes of a picture; the longest matching box id wins.
pub(super) fn split_endpoint(
    value: &Raw,
    box_ids: &[Option<&Raw>],
    has_explicit_port: bool,
) -> Result<Split, ReportFileError> {
    if includes(box_ids.iter().copied(), Some(value)) {
        return Ok(Split::Keep);
    }
    if box_ids.is_empty() {
        return Ok(Split::Keep);
    }
    let value = value
        .as_str()
        .ok_or_else(|| not_a_function(Some(value), "value", "startsWith"))?;
    let mut owner: Option<&Raw> = None;
    for &id in box_ids {
        if !value.starts_with(&format!("{}.", js_string(id))) {
            continue;
        }
        match owner {
            None => owner = id,
            Some(current) => {
                // `id.length > owner.length` reads the new id first.
                if let (Some(a), Some(b)) = (js_length(id)?, js_length(Some(current))?)
                    && a > b
                {
                    owner = id;
                }
            }
        }
    }
    let Some(owner) = owner else {
        return Ok(Split::Keep);
    };
    if has_explicit_port {
        return Ok(Split::Problem(format!("{value} already names a port")));
    }
    let port = match js_length(Some(owner))? {
        // `slice(Infinity + 1)` is `""`, while `slice(-Infinity + 1)` and `slice(NaN + 1)` keep the whole value.
        Some(length) if length == f64::INFINITY => String::new(),
        Some(length) if length.is_finite() => js::utf16_slice(value, (length + 1.0) as isize, None),
        Some(_) | None => value.to_string(),
    };
    if port.is_empty() {
        let owner = js_string(Some(owner));
        return Ok(Split::Problem(format!(
            "{value} names box {owner} with an empty port"
        )));
    }
    Ok(Split::Port {
        owner: owner.clone(),
        port,
    })
}

/// `{ ...value }` of something that is not a mapping: a list's items or a string's units by index,
/// nothing for other scalars. A list keeps its id; a scalar takes an unused one from the top.
fn spread(value: &Raw, next_id: &mut NodeId) -> RawMap {
    let mut fresh = || {
        *next_id -= 1;
        *next_id
    };
    let (id, items) = match value {
        Raw::List(list) => (list.id, list.items.clone()),
        Raw::Str(text) => {
            let chars = units(text)
                .iter()
                .map(|unit| Raw::Str(string(std::slice::from_ref(unit))))
                .collect();
            (fresh(), chars)
        }
        _ => (fresh(), Vec::new()),
    };
    let entries = items.into_iter().enumerate();
    RawMap::new(id, entries.map(|(index, item)| (index.to_string(), item)))
}

fn canonicalize_picture(
    picture: &mut Raw,
    next_id: &mut NodeId,
    problems: &mut Vec<EndpointProblem>,
) -> Result<(), ReportFileError> {
    match &*picture {
        Raw::Map(_) => {}
        Raw::Null => return Err(unreadable(Some(picture), "boxes")),
        other => *picture = Raw::Map(spread(other, next_id)),
    }
    let Raw::Map(picture) = picture else {
        return Ok(());
    };
    let boxes = optional_list(picture.get("boxes"), "(pic.boxes ?? [])", "map")?;
    let box_ids = boxes
        .iter()
        .map(|item| match item {
            Raw::Null => Err(unreadable(Some(item), "id")),
            item => Ok(item.as_map().and_then(|item| item.get("id"))),
        })
        .collect::<Result<Vec<_>, _>>()?;
    optional_list(picture.get("arrows"), "pic.arrows?", "map")?;
    let Some(Raw::List(mut arrows)) = picture.get("arrows").cloned() else {
        picture.remove("arrows");
        return Ok(());
    };
    for arrow in &mut arrows.items {
        match &*arrow {
            Raw::Map(_) => {}
            Raw::Null => return Err(unreadable(Some(arrow), "from")),
            other => *arrow = Raw::Map(spread(other, next_id)),
        }
        let Raw::Map(arrow) = arrow else { continue };
        let original = arrow.clone();
        for (end, port_key) in [("from", "fromPort"), ("to", "toPort")] {
            let Some(value) = original.get(end) else {
                continue;
            };
            match split_endpoint(value, &box_ids, original.contains_key(port_key))? {
                Split::Keep => {}
                Split::Problem(message) => problems.push(EndpointProblem {
                    what: format!(
                        "{}/arrow {}",
                        js_string(picture.get("id")),
                        js_string(original.get("id"))
                    ),
                    message,
                }),
                Split::Port { owner, port } => {
                    arrow.insert(end, owner);
                    arrow.insert(port_key, Raw::Str(port));
                }
            }
        }
    }
    picture.insert("arrows", Raw::List(arrows));
    Ok(())
}

// @topic report-claim-checking
/// Returns a new document whose copied maps keep their `NodeId`.
pub fn canonicalize_arrow_endpoints(
    doc: &ReportDocument,
) -> Result<(ReportDocument, Vec<EndpointProblem>), ReportFileError> {
    let mut out = doc.clone();
    let mut problems = Vec::new();
    optional_list(doc.root.get("pictures"), "doc.pictures?", "map")?;
    if let Some(Raw::List(mut pictures)) = doc.root.get("pictures").cloned() {
        let mut next_id = NodeId::MAX;
        for picture in &mut pictures.items {
            canonicalize_picture(picture, &mut next_id, &mut problems)?;
        }
        out.root.insert("pictures", Raw::List(pictures));
    } else {
        out.root.remove("pictures");
    }
    Ok((out, problems))
}
