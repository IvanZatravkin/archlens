use super::super::Checker;
use super::super::pictures::{MessageCheck, same_context};
use super::flow::FlowOnlyEvidence;
use super::{Arrow, Picture};
use crate::channel_check::check_picture_arrow_channel;
use crate::facts::Message;
use crate::port_check::ArrowWiring;
use archlens_report_model::contract_proof::{is_verified_proof, worst_proof};
use archlens_report_model::doc::{Raw, ReportFileError};
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::{
    ArrowEndpointCheck, ArrowFlowCheck, ArrowProofModel, ArrowTypeCheck, FindingLevel, PortModel,
    ProofLevel,
};
use archlens_types::snapshot::ChannelConfig;

struct ArrowCheck<'s, 'p, 'a> {
    shared: &'s Picture<'p, 'a>,
    arrow: &'s Arrow<'a>,
    element_message: Option<Message>,
    wiring: Option<ArrowWiring>,
    named: Option<&'a Raw>,
    resolved: Option<MessageCheck>,
    resolved_errors: Option<String>,
    message_failed: bool,
    message_failure: String,
    channel: Option<ChannelConfig>,
}

impl<'a> Checker<'a> {
    /// The verdict of one arrow and the findings it raises.
    pub(super) fn check_arrow(
        &mut self,
        shared: &Picture<'_, 'a>,
        arrow: &Arrow<'a>,
    ) -> Result<Option<ArrowProofModel>, ReportFileError> {
        let spec = arrow.spec;
        let what = arrow.what.as_str();
        let element_message = self.elements.get(&spec.id).and_then(|e| e.message.clone());
        let wiring = self.contracts.arrow_wiring.get(&spec.id).cloned();
        let from_context = self.lane_context(super::super::keys::prop(arrow.from, "lane"));
        let to_context = self.lane_context(super::super::keys::prop(arrow.to, "lane"));
        let named = spec.get("message");
        let resolved: Option<MessageCheck> = wiring
            .as_ref()
            .and_then(|w| w.message_id.as_ref())
            .filter(|_| named.is_none())
            .map(|id| {
                self.check_message_for_arrow(
                    &Raw::Str(id.clone()),
                    spec.get("kind"),
                    from_context,
                    to_context,
                    shared.side,
                )
            });
        let named_failed = named.is_some()
            && element_message.as_ref().is_none_or(|m| {
                m.link.movement.contains("transfer") != (arrow.kind() == Some("transfer"))
                    || !same_context(m.from.as_deref(), from_context)
                    || !same_context(m.to.as_deref(), to_context)
            });
        let resolved_errors = resolved
            .as_ref()
            .map(|r| r.errors.join("; "))
            .filter(|errors| !errors.is_empty());
        let message_failed = named_failed || resolved_errors.is_some();
        let message_failure = resolved_errors
            .clone()
            .unwrap_or_else(|| "arrow message check failed".into());
        let channel: Option<ChannelConfig> = (arrow.kind() == Some("channel"))
            .then(|| {
                let id = spec.get("channel").and_then(Raw::as_str)?;
                self.options?.channels.iter().find(|c| c.id == id).cloned()
            })
            .flatten();
        if arrow.kind() == Some("channel")
            && (!spec.get("channel").is_some_and(Raw::truthy)
                || named.is_some()
                || channel.is_none())
        {
            let structural = self
                .findings
                .iter()
                .find(|f| f.level == FindingLevel::Fail && f.what == what);
            let detail = structural.map_or("invalid channel arrow", |f| f.message.as_str());
            return Ok(Some(super::proof(ProofLevel::Fault, detail, None)));
        }
        check_endpoints(
            self,
            ArrowCheck {
                shared,
                arrow,
                element_message,
                wiring,
                named,
                resolved,
                resolved_errors,
                message_failed,
                message_failure,
                channel,
            },
        )
    }
}

fn check_endpoints<'a>(
    checker: &mut Checker<'a>,
    state: ArrowCheck<'_, '_, 'a>,
) -> Result<Option<ArrowProofModel>, ReportFileError> {
    let ports = checker
        .contracts
        .box_ports
        .get(&super::node(state.arrow.from));
    let port_id = |key| state.arrow.spec.get(key).and_then(Raw::as_str);
    let out_port = port_id("fromPort")
        .and_then(|id| ports?.outputs.iter().find(|p| p.id == id))
        .cloned();
    let ports = checker
        .contracts
        .box_ports
        .get(&super::node(state.arrow.to));
    let in_port = port_id("toPort")
        .and_then(|id| ports?.inputs.iter().find(|p| p.id == id))
        .cloned();
    let type_check = state.wiring.as_ref().and_then(|w| w.type_check.clone());
    if let (Some(out_port), Some(in_port), Some(wiring), Some(type_check)) =
        (&out_port, &in_port, &state.wiring, type_check)
    {
        return check_typed_pair(checker, &state, out_port, in_port, wiring, type_check).map(Some);
    }
    check_untyped_pair(checker, state, out_port, in_port).map(Some)
}

fn check_typed_pair<'a>(
    checker: &mut Checker<'a>,
    state: &ArrowCheck<'_, '_, 'a>,
    out_port: &PortModel,
    in_port: &PortModel,
    wiring: &ArrowWiring,
    type_check: ArrowTypeCheck,
) -> Result<ArrowProofModel, ReportFileError> {
    let shared = state.shared;
    let arrow = state.arrow;
    let spec = arrow.spec;
    let what = arrow.what.as_str();
    let mut matched_sites = None;
    let mut quiet_flow = false;
    let mut corroboration = None;
    let flow_check = if arrow.kind() == Some("gpu") {
        checker.gpu_flow(shared, arrow, Some(out_port), in_port)?
    } else if arrow.is_message() {
        if state.message_failed {
            quiet_flow = state.named.is_some();
            super::flow(ProofLevel::Fault, state.message_failure.clone(), None)
        } else if let Some(message) = state.element_message.as_ref().or_else(|| {
            let resolved = state.resolved.as_ref().and_then(|r| r.message.as_ref());
            resolved.filter(|_| {
                !state.named.is_some_and(Raw::truthy) && wiring.proof == ProofLevel::VerifiedMessage
            })
        }) {
            matched_sites = Some(1);
            super::flow(
                ProofLevel::VerifiedMessage,
                super::message_detail(&message.alias, &message.link.movement),
                None,
            )
        } else {
            super::unbacked(arrow.kind().unwrap_or_default())
        }
    } else if matches!(arrow.kind(), Some("call" | "return" | "render")) || state.channel.is_some()
    {
        match &shared.index {
            Some((index, scopes)) => {
                let result = if let Some(channel) = &state.channel {
                    check_picture_arrow_channel(
                        channel,
                        &arrow.from_id,
                        &arrow.to_id,
                        &arrow.anchors,
                        index,
                        scopes,
                    )
                } else if arrow.kind() == Some("render") {
                    crate::call_check::check_picture_arrow_render(
                        spec,
                        &arrow.from_id,
                        &arrow.to_id,
                        &arrow.anchors,
                        index,
                        scopes,
                    )
                } else {
                    checker.call_or_return(shared, arrow, index, scopes)
                };
                if state.channel.is_some() {
                    corroboration = result.proof.corroboration;
                } else {
                    matched_sites = result.proof.matched_sites;
                }
                ArrowFlowCheck {
                    reason_after_detail: true,
                    ..super::flow(
                        result.proof.proof,
                        result.proof.proof_detail,
                        result.proof.reason.as_deref(),
                    )
                }
            }
            None => super::flow(
                ProofLevel::NotChecked,
                super::no_engine_detail(shared.side),
                Some("no-provider"),
            ),
        }
    } else {
        match spec.get("kind") {
            None | Some(Raw::Null) => super::unbacked("non-call"),
            kind => super::unbacked(&js_string(kind)),
        }
    };
    let level = if type_check.proof == ProofLevel::Fault || flow_check.proof == ProofLevel::Fault {
        ProofLevel::Fault
    } else {
        worst_proof(&[type_check.proof, flow_check.proof])
    };
    let unchecked_flow = flow_check.proof == ProofLevel::NotChecked;
    let detail = if is_verified_proof(type_check.proof) && unchecked_flow {
        format!("types match, flow not checked: {}", flow_check.detail)
    } else {
        format!("{}; {}", type_check.detail, flow_check.detail)
    };
    if flow_check.proof == ProofLevel::Fault {
        if !quiet_flow {
            checker.faulted(what, flow_check.detail.clone());
        }
    } else if level == ProofLevel::NotChecked {
        checker.warned(what, detail.clone());
    } else if is_verified_proof(level) {
        checker.passed(what, detail.clone());
    }
    let reason = flow_check
        .reason
        .clone()
        .filter(|_| level == ProofLevel::NotChecked && unchecked_flow);
    let mut verdict = super::proof(level, detail, reason.as_deref());
    verdict.matched_sites = matched_sites;
    verdict.type_check = Some(type_check);
    verdict.flow_check = Some(flow_check);
    verdict.corroboration = corroboration;
    Ok(verdict)
}

fn check_untyped_pair<'a>(
    checker: &mut Checker<'a>,
    state: ArrowCheck<'_, '_, 'a>,
    out_port: Option<PortModel>,
    in_port: Option<PortModel>,
) -> Result<ArrowProofModel, ReportFileError> {
    let what = state.arrow.what.as_str();
    if state.message_failed {
        if state.named.is_none() && state.resolved_errors.is_some() {
            checker.faulted(what, state.message_failure.clone());
        }
        return Ok(super::proof(ProofLevel::Fault, state.message_failure, None));
    }
    if let Some(wiring) = state
        .wiring
        .as_ref()
        .filter(|w| w.proof == ProofLevel::Fault)
    {
        return Ok(super::proof(ProofLevel::Fault, &wiring.proof_detail, None));
    }
    let endpoint = state
        .wiring
        .as_ref()
        .filter(|w| w.type_check.is_none())
        .map(|w| ArrowEndpointCheck {
            proof: w.proof,
            detail: w.proof_detail.clone(),
        });
    let mut verdict = checker.check_flow_only(
        state.shared,
        state.arrow,
        FlowOnlyEvidence {
            out_port: out_port.as_ref(),
            in_port: in_port.as_ref(),
            channel: state.channel.as_ref(),
            wiring: state
                .wiring
                .as_ref()
                .map(|w| (w.proof, w.proof_detail.as_str(), w.message_id.is_some())),
            element_message: state
                .element_message
                .as_ref()
                .map(|m| (m.alias.as_str(), m.link.movement.as_str())),
            resolved_message: state
                .resolved
                .as_ref()
                .and_then(|r| r.message.as_ref())
                .map(|m| (m.alias.as_str(), m.link.movement.as_str())),
        },
    )?;
    if endpoint.is_some() {
        verdict.endpoint_check = endpoint;
    }
    Ok(verdict)
}
