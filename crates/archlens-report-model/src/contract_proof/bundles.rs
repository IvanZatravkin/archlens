use indexmap::{IndexMap, IndexSet};

use crate::records::{BundleMode, PictureLevel, PortModel, ReportElement};

// @topic report-claim-checking
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ArrowBundleSelection {
    pub key: String,
    /// Absent when the arrows do not name the box.
    pub from: Option<String>,
    pub to: Option<String>,
    pub group: Option<String>,
    pub arrow_ids: Vec<String>,
    pub port_names: Vec<String>,
    pub label: String,
}

/// The arrows that share ends and group.
struct Bucket<'a> {
    from: Option<&'a str>,
    to: Option<&'a str>,
    group: Option<&'a str>,
    arrows: Vec<&'a ReportElement>,
}

/// `${from}-${to}`, where an absent end prints as `undefined`.
fn joined_ends(from: Option<&str>, to: Option<&str>, separator: char) -> String {
    let from = from.unwrap_or("undefined");
    let to = to.unwrap_or("undefined");
    format!("{from}{separator}{to}")
}

fn describe_bundle(bucket: &Bucket<'_>, boxes: &[ReportElement]) -> ArrowBundleSelection {
    let &Bucket {
        from, to, group, ..
    } = bucket;
    let arrows = &bucket.arrows;
    let from_box = boxes.iter().find(|item| Some(item.id.as_str()) == from);
    let to_box = boxes.iter().find(|item| Some(item.id.as_str()) == to);
    let name_of = |ports: Option<&[PortModel]>, id: &Option<String>| {
        let id = id.as_ref()?;
        let port = ports?.iter().find(|port| &port.id == id)?;
        Some(port.name.clone())
    };
    let port_names: Vec<String> = arrows
        .iter()
        .map(|arrow| {
            name_of(from_box.map(|b| b.outputs.as_slice()), &arrow.from_port)
                .or_else(|| name_of(to_box.map(|b| b.inputs.as_slice()), &arrow.to_port))
                .or_else(|| arrow.from_port.clone())
                .or_else(|| arrow.to_port.clone())
                .unwrap_or_else(|| arrow.title.clone())
        })
        .collect::<IndexSet<_>>()
        .into_iter()
        .collect();
    let shown = port_names[..port_names.len().min(3)].join(", ");
    let more = match port_names.len() {
        0..=3 => String::new(),
        count => format!(", +{}", count - 3),
    };
    let counted = format!("{} ports: {shown}{more}", arrows.len());
    let pair = joined_ends(from, to, '-');
    ArrowBundleSelection {
        key: group.map_or_else(|| pair.clone(), |group| format!("{pair}-{group}")),
        from: from.map(str::to_string),
        to: to.map(str::to_string),
        group: group.map(str::to_string),
        arrow_ids: arrows.iter().map(|arrow| arrow.id.clone()).collect(),
        port_names,
        label: group.map_or_else(|| counted.clone(), |group| format!("{group} · {counted}")),
    }
}

// @topic report-claim-checking
pub fn select_arrow_bundles(
    level: Option<PictureLevel>,
    bundle: Option<BundleMode>,
    arrows: &[ReportElement],
    boxes: &[ReportElement],
) -> Vec<ArrowBundleSelection> {
    if bundle == Some(BundleMode::Flag(false)) {
        return Vec::new();
    }
    let pair_minimum = if bundle == Some(BundleMode::Flag(true)) {
        Some(2)
    } else if bundle == Some(BundleMode::Auto) || level == Some(PictureLevel::Overview) {
        Some(4)
    } else {
        None
    };
    // Keyed as TypeScript builds the string, so an absent end shares a bucket with the id `undefined`.
    let mut grouped = IndexMap::new();
    let mut paired = IndexMap::new();
    for arrow in arrows {
        if arrow.backward == Some(true) {
            continue;
        }
        let from = arrow.from.as_deref();
        let to = arrow.to.as_deref();
        let group = arrow.group.as_deref();
        let pair = joined_ends(from, to, '\0');
        let (buckets, key) = match group {
            Some(group) => (&mut grouped, format!("{pair}\0{group}")),
            None => (&mut paired, pair),
        };
        buckets
            .entry(key)
            .or_insert_with(|| Bucket {
                from,
                to,
                group,
                arrows: Vec::new(),
            })
            .arrows
            .push(arrow);
    }
    let by_group = grouped.values().filter(|bucket| bucket.arrows.len() >= 2);
    let by_pair = paired
        .values()
        .filter(|bucket| pair_minimum.is_some_and(|minimum| bucket.arrows.len() >= minimum));
    by_group
        .chain(by_pair)
        .map(|bucket| describe_bundle(bucket, boxes))
        .collect()
}
