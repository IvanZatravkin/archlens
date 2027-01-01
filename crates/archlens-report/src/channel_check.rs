//! Port of `src/report/channel-check.ts`.

use std::sync::LazyLock;

use archlens_core::js::{js_cmp, js_trim, json_stringify};
use archlens_engine::snapshot::{js_locale_cmp, matches_any};
use archlens_types::snapshot::{ChannelConfig, ChannelEndpointConfig};
use archlens_types::ts_types::EngineEntity;
use indexmap::{IndexMap, IndexSet};
use regex::Regex;

use crate::call_check::{
    ArrowCallCheckResult, BoxScope, BoxScopeResult, CallSideIndex, labelled_fault,
    location_owned_by_scope, span_end_line, spans_overlap_lines, unchecked,
};
use archlens_report_model::records::{
    ArrowProofLevel, ArrowProofModel, ChannelCorroboration, FileLine, FindingLevel, ResolvedAnchor,
};

/// An endpoint is bound to literal keys, or the reason it is not.
enum EndpointBinding {
    Bound {
        keys: IndexSet<String>,
        locations: Vec<FileLine>,
    },
    Unbound {
        reason: &'static str,
        detail: String,
    },
    /// The configured call sits outside its declared scope, which is a fault.
    OutOfScope { detail: String },
}

fn unbound(reason: &'static str, detail: String) -> EndpointBinding {
    EndpointBinding::Unbound { reason, detail }
}

fn fault(detail: &str) -> ArrowCallCheckResult {
    let message = labelled_fault(detail);
    ArrowCallCheckResult {
        proof: ArrowProofModel {
            proof: ArrowProofLevel::Fault,
            proof_detail: message.clone(),
            reason: None,
            matched_sites: None,
            type_check: None,
            flow_check: None,
            corroboration: None,
            endpoint_check: None,
            from_endpoint: None,
            to_endpoint: None,
            reason_before_detail: false,
        },
        finding_level: FindingLevel::Fail,
        finding_message: message,
    }
}

fn scope_contains_anchor(anchor: &ResolvedAnchor, scope: Option<&BoxScope>) -> bool {
    scope.is_some_and(|scope| {
        location_owned_by_scope(&anchor.file, anchor.line, anchor.end_line, scope)
    })
}

fn anchor_limit(file: &str, index: &CallSideIndex<'_>) -> Option<String> {
    if !index.modules_by_file.contains_key(file) {
        return Some(format!("{file} has no TypeScript module"));
    }
    if index.uncaptured_files.contains(file) {
        return Some(format!("{file} was not captured"));
    }

    let file_limit = index
        .limits_by_file
        .get(file)
        .into_iter()
        .flatten()
        .find(|limit| {
            limit.kind == "parse-error"
                || (limit.kind == "not-collected" && limit.provider == "typescript")
        });
    if let Some(limit) = file_limit {
        return Some(limit.detail.clone());
    }

    index
        .limits_by_provider
        .get("typescript")
        .into_iter()
        .flatten()
        .find(|limit| {
            limit
                .location
                .as_ref()
                .is_none_or(|location| location.file.is_empty())
                && limit.target_file.as_deref().is_none_or(str::is_empty)
                && (limit.kind == "parse-error" || limit.kind == "not-collected")
        })
        .map(|limit| limit.detail.clone())
}

/// The last name of a plain member chain; a computed or called callee has none.
fn callee_name(text: Option<&str>) -> Option<String> {
    static NAME: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^[A-Za-z_$][A-Za-z0-9_$]*$").expect("a fixed expression compiles")
    });
    let text = text?;
    let chain = js_trim(text).replace("?.", ".");
    let callee = js_trim(chain.rsplit('.').next()?);
    (!text.contains(['[', ']']) && NAME.is_match(callee)).then(|| callee.to_string())
}

/// Whether the TypeScript collector reads `file`.
fn has_channel_provider(file: &str) -> bool {
    static SOURCE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i-u)\.(?:[cm]?tsx?|[cm]?jsx?)$").expect("a fixed expression compiles")
    });
    SOURCE.is_match(file) && !file.to_ascii_lowercase().ends_with(".d.ts")
}

fn location_of(site: &EngineEntity) -> FileLine {
    FileLine {
        file: site.location.file.clone(),
        line: site.location.line,
    }
}

/// The `literal` sites of the key that `endpoint` names in one call.
fn key_literals<'e>(
    call: &EngineEntity,
    endpoint: &ChannelEndpointConfig,
    index: &CallSideIndex<'e>,
) -> Vec<&'e EngineEntity> {
    index
        .sites_by_file
        .get(call.location.file.as_str())
        .into_iter()
        .flatten()
        .copied()
        .filter(|site| {
            let attr = |key: &str| site.attrs.as_ref().and_then(|attrs| attrs.get(key));
            site.subkind.as_deref() == Some("literal")
                && attr("call").and_then(|value| value.as_str()) == Some(call.id.as_str())
                && attr("argument").and_then(|value| value.as_f64())
                    == Some(endpoint.key_arg as f64)
                && match &endpoint.key_prop {
                    None => attr("property").is_none(),
                    Some(property) => {
                        attr("property").and_then(|value| value.as_str()) == Some(property)
                    }
                }
        })
        .collect()
}

fn bind_endpoint(
    endpoint: &ChannelEndpointConfig,
    anchors: &[&ResolvedAnchor],
    index: &CallSideIndex<'_>,
    role: &str,
) -> EndpointBinding {
    for anchor in anchors {
        if !has_channel_provider(&anchor.file) {
            return unbound(
                "no-channel-provider",
                format!("{} has no TypeScript channel provider", anchor.file),
            );
        }
        if let Some(limit) = anchor_limit(&anchor.file, index) {
            return unbound("limit", limit);
        }
    }

    let mut calls: IndexMap<&str, &EngineEntity> = IndexMap::new();
    for anchor in anchors {
        let sites = index.sites_by_file.get(anchor.file.as_str());
        for &site in sites.into_iter().flatten() {
            let location = &site.location;
            if !matches!(site.subkind.as_deref(), Some("call" | "construct"))
                || site.provider != "typescript"
                || !spans_overlap_lines(
                    location.line,
                    span_end_line(location.line, location.end_line),
                    anchor.line,
                    anchor.end_line,
                )
            {
                continue;
            }
            let Some(name) = callee_name(site.text.as_deref()) else {
                return unbound(
                    "dynamic-callee",
                    format!("{}:{} has a dynamic callee", anchor.file, location.line),
                );
            };
            if name == endpoint.call {
                if !matches_any(&location.file, &endpoint.scope) {
                    return EndpointBinding::OutOfScope {
                        detail: format!(
                            "{}:{} is outside declared {role}.scope",
                            location.file, location.line
                        ),
                    };
                }
                calls.insert(site.id.as_str(), site);
            }
        }
    }

    if calls.is_empty() {
        return unbound(
            "no-channel-site",
            format!(
                "no {} call site in the anchored {role} scope",
                endpoint.call
            ),
        );
    }

    let mut keys = IndexSet::new();
    let mut locations: IndexMap<(&str, u32), FileLine> = IndexMap::new();
    for &call in calls.values() {
        let at = &call.location;
        let literals = key_literals(call, endpoint, index);
        let key = match literals.as_slice() {
            [literal] => literal.text.as_deref(),
            _ => None,
        };
        let Some(key) = key else {
            return unbound(
                "dynamic-key",
                format!(
                    "{}:{} does not have exactly one literal channel key",
                    at.file, at.line
                ),
            );
        };
        if role == "receive" && key.contains([':', '{', '*', '(']) {
            return unbound(
                "pattern-key",
                format!("{}:{} uses pattern key {}", at.file, at.line, quoted(key)),
            );
        }
        keys.insert(key.to_string());
        locations.insert((at.file.as_str(), at.line), location_of(call));
    }

    let mut locations: Vec<FileLine> = locations.into_values().collect();
    locations.sort_by(|a, b| js_locale_cmp(&a.file, &b.file).then(a.line.cmp(&b.line)));
    EndpointBinding::Bound { keys, locations }
}

fn quoted(key: &str) -> String {
    json_stringify(&key.into())
}

fn sorted(mut texts: Vec<String>) -> Vec<String> {
    texts.sort_by(|a, b| js_cmp(a, b));
    texts
}

fn format_keys(keys: &[String]) -> String {
    keys.iter()
        .map(|key| quoted(key))
        .collect::<Vec<_>>()
        .join(", ")
}

fn format_locations(locations: &[FileLine]) -> String {
    let texts = locations
        .iter()
        .map(|at| format!("{}:{}", at.file, at.line));
    sorted(texts.collect()).join(", ")
}

// @topic report-claim-checking
/// The result's proof is `not-checked` or `fault`, never a verified level.
pub fn check_picture_arrow_channel(
    channel: &ChannelConfig,
    from_box_id: &str,
    to_box_id: &str,
    arrow_anchors: &[ResolvedAnchor],
    index: &CallSideIndex<'_>,
    scopes: &BoxScopeResult,
) -> ArrowCallCheckResult {
    let id = &channel.id;
    let from_scope = scopes.boxes.get(from_box_id);
    let to_scope = scopes.boxes.get(to_box_id);
    if scopes.overlapping_boxes.contains(from_box_id)
        || scopes.overlapping_boxes.contains(to_box_id)
        || from_scope.is_some_and(|scope| scope.overlapping)
        || to_scope.is_some_and(|scope| scope.overlapping)
    {
        return unchecked(
            "ambiguous-scope",
            &format!("channel {id} has overlapping box scope"),
        );
    }

    let anchored_in = |scope| {
        arrow_anchors
            .iter()
            .filter(|anchor| anchor.side == index.side && scope_contains_anchor(anchor, scope))
            .collect::<Vec<&ResolvedAnchor>>()
    };
    let send_anchors = anchored_in(from_scope);
    let receive_anchors = anchored_in(to_scope);
    if send_anchors.is_empty() || receive_anchors.is_empty() {
        return unchecked(
            "unanchored",
            &format!("channel {id} has no anchors for both endpoints"),
        );
    }

    let send = bind_endpoint(&channel.send, &send_anchors, index, "send");
    let receive = bind_endpoint(&channel.receive, &receive_anchors, index, "receive");
    let failed = |role: &str, binding: &EndpointBinding| match binding {
        EndpointBinding::Bound { .. } => None,
        EndpointBinding::OutOfScope { detail } => {
            Some(fault(&format!("channel {id}: {role} {detail}")))
        }
        EndpointBinding::Unbound { reason, detail } => {
            Some(unchecked(reason, &format!("channel {id}: {detail}")))
        }
    };
    if let Some(result) = failed("send", &send).or_else(|| failed("receive", &receive)) {
        return result;
    }
    let (
        EndpointBinding::Bound {
            keys: send_keys,
            locations: send_at,
        },
        EndpointBinding::Bound {
            keys: receive_keys,
            locations: receive_at,
        },
    ) = (send, receive)
    else {
        unreachable!("an endpoint that is not bound has returned");
    };

    let shared = sorted(
        send_keys
            .iter()
            .filter(|key| receive_keys.contains(*key))
            .cloned()
            .collect(),
    );
    if shared.is_empty() {
        return fault(&format!(
            "channel {id}: sender sends {} ({}); receiver registers only {} ({})",
            format_keys(&sorted(send_keys.into_iter().collect())),
            format_locations(&send_at),
            format_keys(&sorted(receive_keys.into_iter().collect())),
            format_locations(&receive_at),
        ));
    }

    let mut result = unchecked(
        "channel-pattern",
        &format!(
            "channel {id} pattern match {} (send {}, receive {}); a pattern match does not prove one runtime connection",
            format_keys(&shared),
            format_locations(&send_at),
            format_locations(&receive_at),
        ),
    );
    result.proof.corroboration = Some(ChannelCorroboration {
        channel: id.clone(),
        keys: shared,
        send: send_at,
        receive: receive_at,
    });
    result
}

#[cfg(test)]
mod tests;
