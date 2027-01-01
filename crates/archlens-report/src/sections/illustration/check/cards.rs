use super::{anchor_sources, list, required};
use crate::checker::Checker;
use crate::checker::keys::Kind;
use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::records::ResolvedAnchor;
use archlens_report_model::sections::{CardFact, FactChange, IllustrationFrame, valid_png_name};
use indexmap::IndexMap;

const CARD: Kind = Kind::Section {
    captions: &["title", "summary", "alt"],
    fields: &["png", "facts", "anchors"],
    forbidden: None,
};
const FACT: Kind = Kind::Section {
    captions: &["label"],
    fields: &["value", "fault"],
    forbidden: None,
};

pub(super) fn card(
    c: &mut Checker<'_>,
    raw: &Raw,
    what: &str,
) -> Option<IllustrationFrame<Vec<ResolvedAnchor>>> {
    let Some(map) = raw.as_map() else {
        c.failed(what, "card must be a mapping");
        return None;
    };
    c.keys_map(CARD, map, what);
    let title = required(c, map, "title", what);
    let summary = required(c, map, "summary", what);
    let png = map.get("png").map(|_| required(c, map, "png", what));
    let alt = map.get("alt").map(|_| required(c, map, "alt", what));
    if png.is_some() != alt.is_some() {
        c.failed(what, "png and alt must be supplied together");
    }
    if let Some(name) = &png
        && !valid_png_name(name)
    {
        c.failed(
            what,
            format!("png must be a safe .png leaf name, got {name:?}"),
        );
    }
    let facts = facts(c, map, what);
    let source = anchor_sources(c, map, what, CARD);
    Some(IllustrationFrame {
        title,
        png,
        alt,
        caption: summary,
        source,
        facts,
    })
}

fn facts(c: &mut Checker<'_>, map: &RawMap, what: &str) -> Vec<CardFact> {
    let items = list(map.get("facts"), c, &format!("{what}.facts"));
    if items.is_empty() {
        c.failed(what, "facts must be a nonempty list");
    }
    let mut labels = IndexMap::<String, ()>::new();
    let mut facts = Vec::new();
    for (i, item) in items.iter().enumerate() {
        let label = format!("{what}.facts[{}]", i + 1);
        let Some(fact) = item.as_map() else {
            c.failed(&label, "fact must be a mapping");
            continue;
        };
        c.keys_map(FACT, fact, &label);
        c.captions_of_map(FACT, fact, Some("head"), &label);
        let name = required(c, fact, "label", &label);
        if labels.insert(name.clone(), ()).is_some() {
            c.failed(&label, format!("duplicate fact label {name:?}"));
        }
        let value = required(c, fact, "value", &label);
        let fault = match fact.get("fault") {
            Some(value) => value.as_bool().unwrap_or_else(|| {
                c.failed(&label, "fault must be a boolean");
                false
            }),
            None => false,
        };
        facts.push(CardFact {
            label: name,
            value: Some(value),
            fault,
            change: FactChange::Same,
        });
    }
    facts
}

pub(super) fn align_card_facts(frames: &mut [IllustrationFrame<Vec<ResolvedAnchor>>]) {
    let mut labels = IndexMap::<String, usize>::new();
    for frame in frames.iter() {
        for fact in &frame.facts {
            if !labels.contains_key(&fact.label) {
                let index = labels.len();
                labels.insert(fact.label.clone(), index);
            }
        }
    }
    let mut previous = IndexMap::<String, String>::new();
    for (step, frame) in frames.iter_mut().enumerate() {
        let current = frame
            .facts
            .drain(..)
            .filter_map(|fact| fact.value.map(|value| (fact.label, (value, fact.fault))))
            .collect::<IndexMap<_, _>>();
        frame.facts = labels
            .keys()
            .map(|label| match current.get(label) {
                Some((value, fault)) => {
                    let change = if step == 0 {
                        FactChange::Same
                    } else {
                        match previous.get(label) {
                            None => FactChange::New,
                            Some(old) if old == value => FactChange::Same,
                            Some(_) => FactChange::Changed,
                        }
                    };
                    CardFact {
                        label: label.clone(),
                        value: Some(value.clone()),
                        fault: *fault,
                        change,
                    }
                }
                None => CardFact {
                    label: label.clone(),
                    value: None,
                    fault: false,
                    change: FactChange::Missing,
                },
            })
            .collect();
        previous = current
            .iter()
            .map(|(label, (value, _))| (label.clone(), value.clone()))
            .collect();
    }
}
