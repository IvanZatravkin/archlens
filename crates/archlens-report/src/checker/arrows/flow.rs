use super::super::Checker;
use super::super::keys::prop;
use super::{Arrow, Picture};
use crate::anchor_select::{ScanLanguage, mask_non_code};
use crate::call_check::check_picture_arrow_render;
use crate::channel_check::check_picture_arrow_channel;
use crate::contract_proof::normalize_port_id;
use crate::gpu_flow::{GpuFlowInput, check_gpu_flow};
use archlens_report_model::contract_proof::is_verified_proof;
use archlens_report_model::doc::{Raw, RawMap, ReportFileError};
use archlens_report_model::js_raw::optional_list;
use archlens_report_model::records::{
    ArrowFlowCheck, ArrowProofModel, FindingLevel, PortModel, ProofLevel, ResolvedAnchor,
};
use archlens_types::snapshot::ChannelConfig;

pub(super) struct FlowOnlyEvidence<'e> {
    pub(super) out_port: Option<&'e PortModel>,
    pub(super) in_port: Option<&'e PortModel>,
    pub(super) channel: Option<&'e ChannelConfig>,
    pub(super) wiring: Option<(ProofLevel, &'e str, bool)>,
    pub(super) element_message: Option<(&'e str, &'e str)>,
    pub(super) resolved_message: Option<(&'e str, &'e str)>,
}

/// The authored port of a box whose id is `port`.
fn port_spec<'a>(
    owner: &'a Raw,
    list: &str,
    port: Option<&Raw>,
) -> Result<Option<&'a RawMap>, ReportFileError> {
    let Some(ports) = prop(owner, list) else {
        return Ok(None);
    };
    for item in optional_list(Some(ports), list, "find")? {
        let Some(item) = item.as_map() else { continue };
        if port.and_then(Raw::as_str) == Some(&normalize_port_id(item)?) {
            return Ok(Some(item));
        }
    }
    Ok(None)
}

impl<'a> Checker<'a> {
    pub(super) fn gpu_flow(
        &mut self,
        shared: &Picture<'_, 'a>,
        arrow: &Arrow<'a>,
        out_port: Option<&PortModel>,
        in_port: &PortModel,
    ) -> Result<ArrowFlowCheck, ReportFileError> {
        let side = shared.side;
        let on_side = |anchors: Vec<ResolvedAnchor>| -> Vec<ResolvedAnchor> {
            anchors.into_iter().filter(|a| a.side == side).collect()
        };
        let out_spec = match out_port {
            Some(_) => port_spec(arrow.from, "outputs", arrow.spec.get("fromPort"))?,
            None => None,
        };
        let in_spec = port_spec(arrow.to, "inputs", arrow.spec.get("toPort"))?;
        let port_or_box = |spec: Option<&RawMap>, owner: &Raw| {
            let ports = spec.and_then(|s| self.contracts.anchors.get(&s.id));
            let ports = on_side(ports.cloned().unwrap_or_default());
            if ports.is_empty() {
                on_side(self.anchors_of(super::node(owner)))
            } else {
                ports
            }
        };
        let out_anchors = match out_port {
            Some(_) => port_or_box(out_spec, arrow.from),
            None => Vec::new(),
        };
        let in_anchors = port_or_box(in_spec, arrow.to);
        let host_anchors = on_side(arrow.anchors.clone());
        let facts = self.facts;
        let host_text = |a: &ResolvedAnchor| {
            let lines = facts.lines(side, &a.file).unwrap_or_default();
            let end = (a.end_line as usize).min(lines.len());
            let start = (a.line.saturating_sub(1) as usize).min(end);
            mask_non_code(&lines[start..end].join("\n"), ScanLanguage::Rust)
        };
        check_gpu_flow(GpuFlowInput {
            out_port,
            out_anchors: &out_anchors,
            in_port,
            resolved_slot: in_spec.and_then(|s| self.contracts.resolved_slots.get(&s.id).copied()),
            in_anchors: &in_anchors,
            host_anchors: &host_anchors,
            host_text: &host_text,
            frame: shared.frame,
        })
    }

    /// An arrow without a typed pair of ports.
    pub(super) fn check_flow_only(
        &mut self,
        shared: &Picture<'_, 'a>,
        arrow: &Arrow<'a>,
        evidence: FlowOnlyEvidence<'_>,
    ) -> Result<ArrowProofModel, ReportFileError> {
        let FlowOnlyEvidence {
            out_port,
            in_port,
            channel,
            wiring,
            element_message,
            resolved_message,
        } = evidence;
        let what = arrow.what.as_str();
        let named = arrow.spec.get("message").is_some_and(Raw::truthy);
        if arrow.kind() == Some("gpu")
            && let Some(verdict) = self.gpu_flow_only(shared, arrow, out_port, in_port)?
        {
            return Ok(verdict);
        }
        // The message the review confirms: the one a port names, or with no engine the arrow's own.
        let port_message = resolved_message.filter(|_| {
            arrow.is_message()
                && !named
                && wiring.is_some_and(|w| w.0 == ProofLevel::VerifiedMessage)
        });
        let own_message = element_message.filter(|_| arrow.is_message() && shared.index.is_none());
        let unconfirmed =
            wiring.filter(|w| arrow.is_message() && !named && w.2 && w.0 == ProofLevel::NotChecked);
        let channel_verdict = channel.is_some() || arrow.kind() == Some("render");
        if shared.index.is_none() || !channel_verdict {
            if let Some((alias, movement)) = port_message.or(own_message) {
                let detail = super::message_detail(alias, movement);
                self.passed(what, detail.clone());
                let mut verdict = super::proof(ProofLevel::VerifiedMessage, detail, None);
                verdict.matched_sites = Some(1);
                return Ok(verdict);
            }
            if let Some((_, detail, _)) = unconfirmed {
                self.warned(what, detail);
                return Ok(super::proof(
                    ProofLevel::NotChecked,
                    detail,
                    Some("unbacked"),
                ));
            }
        }
        let Some((index, scopes)) = &shared.index else {
            let detail = super::no_engine_detail(shared.side);
            if matches!(
                arrow.kind(),
                Some("call" | "gpu" | "return" | "render" | "channel")
            ) {
                self.warned(what, detail.clone());
            }
            return Ok(super::proof(
                ProofLevel::NotChecked,
                detail,
                Some("no-provider"),
            ));
        };
        if arrow.kind() == Some("render") {
            let result = check_picture_arrow_render(
                arrow.spec,
                &arrow.from_id,
                &arrow.to_id,
                &arrow.anchors,
                index,
                scopes,
            );
            match result.finding_level {
                FindingLevel::Fail => self.faulted(what, result.finding_message),
                FindingLevel::Warn => self.warned(what, result.finding_message),
                _ => self.passed(what, result.finding_message),
            }
            return Ok(result.proof);
        }
        if let Some(channel) = channel {
            let result = check_picture_arrow_channel(
                channel,
                &arrow.from_id,
                &arrow.to_id,
                &arrow.anchors,
                index,
                scopes,
            );
            match result.finding_level {
                FindingLevel::Fail => self.faulted(what, result.finding_message),
                _ => self.warned(what, result.finding_message),
            }
            return Ok(result.proof);
        }
        let result = self.call_or_return(shared, arrow, index, scopes);
        let warned_already =
            arrow.is_message() && !named && result.proof.reason.as_deref() == Some("unbacked");
        if !warned_already {
            match result.finding_level {
                FindingLevel::Fail => self.faulted(what, result.finding_message),
                FindingLevel::Warn => self.warned(what, result.finding_message),
                _ => self.passed(what, result.finding_message),
            }
        }
        Ok(result.proof)
    }

    fn gpu_flow_only(
        &mut self,
        shared: &Picture<'_, 'a>,
        arrow: &Arrow<'a>,
        out_port: Option<&PortModel>,
        in_port: Option<&PortModel>,
    ) -> Result<Option<ArrowProofModel>, ReportFileError> {
        let what = arrow.what.as_str();
        if let Some(in_port) = in_port {
            let check = self.gpu_flow(shared, arrow, out_port, in_port)?;
            let reason = check
                .reason
                .clone()
                .filter(|_| check.proof == ProofLevel::NotChecked);
            if check.proof == ProofLevel::Fault {
                self.faulted(what, check.detail.clone());
            } else if check.proof == ProofLevel::NotChecked {
                self.warned(what, check.detail.clone());
            } else if is_verified_proof(check.proof) {
                self.passed(what, check.detail.clone());
            }
            let mut verdict = super::proof(check.proof, &check.detail, reason.as_deref());
            verdict.flow_check = Some(check);
            return Ok(Some(verdict));
        }
        if out_port.is_some() {
            let detail = "consumer input port not named";
            self.warned(what, detail);
            let mut verdict =
                super::proof(ProofLevel::NotChecked, detail, Some("no-consumer-slot"));
            verdict.reason_before_detail = true;
            return Ok(Some(verdict));
        }
        Ok(None)
    }
}
