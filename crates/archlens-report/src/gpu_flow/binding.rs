use std::sync::LazyLock;

use archlens_core::js;
use regex::Regex;

use crate::contract_proof::parse_wgsl_slot;
use archlens_report_model::js_raw::js_string_or_empty;
use archlens_report_model::records::ResolvedAnchor;
use archlens_report_model::text_scan::pattern;

use super::{BoundHostSlot, FlowDecision, GpuFlowInput, fault, slot_text, unchecked};

#[derive(Clone, Copy, PartialEq, Eq)]
enum SiteKind {
    Binding,
    Group,
}

struct HostHit {
    kind: SiteKind,
    index: f64,
    site: String,
}

/// The binding and group indices a masked Rust excerpt sets, with their line offsets, in line order.
fn rust_host_sites(text: &str) -> Vec<(SiteKind, f64, usize)> {
    // `binding:` covers struct literals; `*_entry(N, …)` covers a helper that wraps one.
    static SITES: LazyLock<[(SiteKind, Regex); 3]> = LazyLock::new(|| {
        [
            (
                SiteKind::Binding,
                pattern(r"(?-u:\b)binding{s}*:{s}*([0-9]+)"),
            ),
            (
                SiteKind::Binding,
                pattern(r"(?-u:\b)[A-Za-z0-9_]+_entry{s}*\({s}*([0-9]+){s}*[,)]"),
            ),
            (
                SiteKind::Group,
                pattern(r"(?-u:\b)set_bind_group{s}*\({s}*([0-9]+)"),
            ),
        ]
    });
    let mut sites = Vec::new();
    for (kind, pattern) in SITES.iter() {
        for found in pattern.captures_iter(text) {
            let start = found.get_match().start();
            let offset = text[..start].matches('\n').count();
            let index = found[1].parse().unwrap_or(f64::INFINITY);
            sites.push((*kind, index, offset));
        }
    }
    sites.sort_by_key(|&(_, _, offset)| offset);
    sites
}

/// The first site of each distinct index, so one value bound on several lines counts once.
fn first_hits(hits: &[HostHit], kind: SiteKind) -> Vec<&HostHit> {
    let mut seen: Vec<&HostHit> = Vec::new();
    for hit in hits.iter().filter(|hit| hit.kind == kind) {
        if seen.iter().all(|first| first.index != hit.index) {
            seen.push(hit);
        }
    }
    seen
}

fn describe(hits: &[&HostHit]) -> String {
    hits.iter()
        .map(|hit| {
            let kind = match hit.kind {
                SiteKind::Binding => "binding",
                SiteKind::Group => "group",
            };
            let index = js::number_to_string(hit.index);
            format!("@{kind}({index}) at {}", hit.site)
        })
        .collect::<Vec<_>>()
        .join(", ")
}

pub(super) fn check_host_binding(input: &GpuFlowInput<'_>) -> FlowDecision<BoundHostSlot> {
    let rust_anchors: Vec<&ResolvedAnchor> = input
        .host_anchors
        .iter()
        .filter(|anchor| anchor.file.ends_with(".rs"))
        .collect();
    if rust_anchors.is_empty() {
        static SCRIPT: LazyLock<Regex> = LazyLock::new(|| pattern(r"\.[cm]?[jt]sx?$"));
        let script_only = !input.host_anchors.is_empty()
            && input
                .host_anchors
                .iter()
                .all(|anchor| SCRIPT.is_match(&anchor.file));
        return FlowDecision::Done(if script_only {
            unchecked(
                "host-binding-unsupported",
                "host binding is in TypeScript or JavaScript, which this flow check does not read",
            )
        } else {
            unchecked(
                "no-host-binding",
                "no Rust host binding anchor on this arrow",
            )
        });
    }

    let in_name = &input.in_port.name;
    let slot = input
        .resolved_slot
        .unwrap_or_else(|| parse_wgsl_slot(&js_string_or_empty(input.in_port.slot.as_ref())));
    let Some(slot_binding) = slot.binding else {
        return FlowDecision::Done(unchecked(
            "no-consumer-slot",
            format!("consumer {in_name} has no @binding slot"),
        ));
    };

    let hits: Vec<HostHit> = rust_anchors
        .iter()
        .flat_map(|anchor| {
            rust_host_sites(&(input.host_text)(anchor))
                .into_iter()
                .map(|(kind, index, offset)| HostHit {
                    kind,
                    index,
                    site: format!("{}:{}", anchor.file, anchor.line as usize + offset),
                })
        })
        .collect();
    let bindings = first_hits(&hits, SiteKind::Binding);
    let binding = match bindings[..] {
        [] => {
            return FlowDecision::Done(unchecked(
                "no-binding-index",
                "host lines bind no @binding index",
            ));
        }
        [binding] => binding,
        _ => {
            let listed = describe(&bindings);
            return FlowDecision::Done(unchecked(
                "ambiguous-host-binding",
                format!("host anchor covers several bindings: {listed}"),
            ));
        }
    };
    if binding.index != slot_binding {
        let index = js::number_to_string(binding.index);
        return FlowDecision::Done(fault(
            format!(
                "host binding at {} binds @binding({index}); consumer {in_name} is {}",
                binding.site,
                slot_text(slot.group, slot_binding)
            ),
            &binding.site,
        ));
    }

    // A host line that sets two bind groups cannot be tied to one slot, so it is reported.
    let groups = first_hits(&hits, SiteKind::Group);
    if groups.len() > 1 {
        let listed = describe(&groups);
        return FlowDecision::Done(unchecked(
            "ambiguous-host-binding",
            format!("host lines set several bind groups: {listed}"),
        ));
    }
    if let (Some(group), Some(slot_group)) = (groups.first(), slot.group)
        && group.index != slot_group
    {
        let index = js::number_to_string(group.index);
        return FlowDecision::Done(fault(
            format!(
                "host bind group at {} binds @group({index}); consumer {in_name} is {}",
                group.site,
                slot_text(slot.group, slot_binding)
            ),
            &group.site,
        ));
    }

    FlowDecision::Match(BoundHostSlot {
        slot,
        slot_binding,
        binding_index: binding.index,
        site: binding.site.clone(),
    })
}
