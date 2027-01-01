use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::js_raw::{js_string, strict_eq};
use archlens_report_model::records::{
    AccessDirection, CheckedAccessInfo, FrameHazard, FrameHazardKind, FramePanelRole, ProofLevel,
};
use archlens_report_model::sections::{FrameAccessModel, FrameResourceVersionNode};

use super::super::panels::{frame_panel, panel_info};
use super::super::shape::{anchored_call_shape, snippet_text};
use super::super::spec::{truthy, value_or, version_of};
use super::Resolver;
use crate::resolution::panel_slug;

fn resource_title(resolver: &Resolver<'_, '_>, id: &str) -> Raw {
    resolver.resources.get(id).map_or_else(
        || Raw::Str(id.into()),
        |resource| value_or(resource, "title", id),
    )
}

/// The node and panel of one resource version, made on its first use.
fn resource_version(resolver: &mut Resolver<'_, '_>, resource: &str, version: &Raw) {
    let shown = js_string(Some(version));
    let key = format!("{resource}@{shown}");
    if resolver.versions.contains_key(&key) {
        return;
    }
    let Some(&spec) = resolver.resources.get(resource) else {
        return;
    };
    let title = js_string(Some(&resource_title(resolver, resource)));
    let format = truthy(spec, "format");
    let size = truthy(spec, "size");
    let seeded = spec.get("seeded").is_some_and(Raw::truthy);
    let sub = [&format, &size]
        .into_iter()
        .flatten()
        .map(|value| js_string(Some(value)))
        .chain(seeded.then(|| "seeded".to_string()))
        .collect::<Vec<_>>()
        .join(" · ");
    let panel_id = format!("frame-res-{}", panel_slug(&key));
    let anchors = resolver
        .checked
        .resource_anchors
        .get(&spec.id)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let found = (!anchors.is_empty())
        .then(|| {
            anchored_call_shape(
                &snippet_text(resolver.facts, anchors),
                &resolver.checked.rules,
            )
        })
        .flatten();
    let (proof, detail) = match found {
        Some(found) => (ProofLevel::CallShape, format!("matched {found}")),
        None if anchors.is_empty() => {
            (ProofLevel::Authored, "authored resource declaration".into())
        }
        None => (
            ProofLevel::Authored,
            "anchored resource declaration; no call-shape pattern matched".into(),
        ),
    };
    let mut info = panel_info(FramePanelRole::Resource, proof, &detail);
    info.resource = Some(resource.into());
    info.version = Some(version.clone());
    info.format = format;
    info.size = size;
    info.seeded = seeded.then_some(true);
    let panel = frame_panel(
        &panel_id,
        format!("{title} ({shown})"),
        truthy(spec, "caption"),
        info,
        anchors,
        resolver.snippets,
    );
    resolver.panels.push(panel);
    let hazard = resolver
        .checked
        .hazards
        .iter()
        .any(|h| format!("{}@{}", h.resource, js_string(Some(&h.version))) == key);
    resolver.versions.insert(
        key.clone(),
        FrameResourceVersionNode {
            id: key,
            resource: resource.into(),
            version: version.clone(),
            title: format!("{title}@{shown}"),
            sub: (!sub.is_empty()).then_some(sub),
            seeded: seeded.then_some(true),
            hazard: hazard.then_some(true),
            panel_id,
        },
    );
}

fn access(
    resolver: &mut Resolver<'_, '_>,
    step: &RawMap,
    step_id: &str,
    access: &RawMap,
    direction: AccessDirection,
    index: usize,
) -> FrameAccessModel {
    let version = version_of(access);
    let shown = js_string(Some(&version));
    let resource = js_string(access.get("resource"));
    resource_version(resolver, &resource, &version);
    let info = resolver
        .checked
        .accesses
        .get(&access.id)
        .cloned()
        .unwrap_or_else(|| CheckedAccessInfo {
            proof: ProofLevel::Authored,
            proof_detail: "authored in report YAML".into(),
            anchors: Vec::new(),
            conflicts: None,
        });
    let resource_title = resource_title(resolver, &resource);
    let word = direction.as_str();
    let panel_id = panel_slug(&format!("frame-acc-{step_id}-{}-{index}", &word[..1]));
    let related: Vec<&FrameHazard> = resolver
        .checked
        .hazards
        .iter()
        .filter(|h| {
            h.step_id == step_id
                && h.resource == resource
                && strict_eq(Some(&h.version), Some(&version))
        })
        .collect();
    let conflicts = info.conflicts.unwrap_or_default();
    let hazard = !conflicts.is_empty()
        || related.iter().any(|h| {
            h.kind == FrameHazardKind::SamePassReadWrite || direction == AccessDirection::Read
        });
    let hazard_detail = conflicts
        .iter()
        .map(String::as_str)
        .chain(related.iter().map(|h| h.message.as_str()))
        .collect::<Vec<_>>()
        .join("; ");
    let mode = js_string(access.get("mode"));
    let load_op = truthy(access, "loadOp");
    let store_op = truthy(access, "storeOp");
    let slot = truthy(access, "slot");
    let caption = truthy(access, "caption");

    let mut panel = panel_info(FramePanelRole::Access, info.proof, &info.proof_detail);
    panel.direction = Some(direction);
    panel.mode = Some(mode.clone());
    panel.resource = Some(resource.clone());
    panel.version = Some(version.clone());
    panel.load_op = load_op.clone();
    panel.store_op = store_op.clone();
    panel.slot = slot.clone();
    panel.hazard = hazard.then_some(hazard_detail);
    let title = format!(
        "{}: {word} {}@{shown}",
        js_string(Some(&value_or(step, "title", step_id))),
        js_string(Some(&resource_title))
    );
    let panel = frame_panel(
        &panel_id,
        title,
        caption.clone(),
        panel,
        &info.anchors,
        resolver.snippets,
    );
    resolver.panels.push(panel);
    FrameAccessModel {
        id: format!("{step_id}-{word}-{index}"),
        direction,
        resource,
        resource_title,
        mode,
        version,
        load_op,
        store_op,
        slot,
        proof: info.proof,
        proof_detail: info.proof_detail,
        caption,
        hazard: hazard.then_some(true),
        panel_id,
    }
}

pub(super) fn accesses(
    resolver: &mut Resolver<'_, '_>,
    step: &RawMap,
    step_id: &str,
    direction: AccessDirection,
) -> Vec<FrameAccessModel> {
    let key = match direction {
        AccessDirection::Read => "reads",
        AccessDirection::Write => "writes",
    };
    step.get(key)
        .and_then(Raw::as_list)
        .into_iter()
        .flat_map(|list| &list.items)
        .filter_map(Raw::as_map)
        .enumerate()
        .map(|(index, entry)| access(resolver, step, step_id, entry, direction, index))
        .collect()
}
