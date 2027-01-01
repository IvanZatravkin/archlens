//! A port backed by WGSL: a binding slot, else an entry point, function or binding, all as Naga
//! reports them.

mod binding;
mod names;
mod shader;

use archlens_types::graph::{Located, WgslEntryAccessMode, WgslIrBinding, WgslIrEntryPoint};
use indexmap::IndexSet;

use super::Checker;
use super::port::{Checked, PortSite, PortSpec};
use super::sides::WgslFile;
use crate::contract_proof::{
    NagaModeCompatibility, WgslSlotInfo, naga_mode_compatibility, parse_wgsl_slot,
};
use archlens_report_model::doc::ReportFileError;
use archlens_report_model::js_raw::js_string_or_empty;
use archlens_report_model::records::{ContractTypeKind, FlowSide, ResolvedAnchor};
use archlens_report_model::text_scan::pattern;

/// The parts every WGSL sub-rule reads.
struct WgslPort<'a, 'p> {
    side: FlowSide,
    port: &'a PortSpec<'p>,
    slot: WgslSlotInfo,
    anchor: Option<&'a ResolvedAnchor>,
}

impl Checker<'_, '_, '_> {
    /// `None` when nothing makes this a WGSL port.
    pub(super) fn check_wgsl_port(
        &mut self,
        site: &PortSite<'_>,
        port: &PortSpec<'_>,
        resolved: &[ResolvedAnchor],
    ) -> Result<Option<Checked>, ReportFileError> {
        let spec = port.spec;
        let from_slot = parse_wgsl_slot(&js_string_or_empty(spec.get("slot")));
        let from_text = parse_wgsl_slot(&format!(
            "{} {}",
            port.name,
            js_string_or_empty(spec.get("type"))
        ));
        let slot = WgslSlotInfo {
            group: from_slot.group.or(from_text.group),
            binding: from_slot.binding.or(from_text.binding),
            stage: from_slot.stage.or(from_text.stage),
        };
        let on_side = |anchor: &&ResolvedAnchor| anchor.side == site.side;
        let in_wgsl = |anchor: &&ResolvedAnchor| anchor.file.ends_with(".wgsl");
        let port_anchors: Vec<&ResolvedAnchor> =
            resolved.iter().filter(on_side).filter(in_wgsl).collect();
        let box_anchors: Vec<&ResolvedAnchor> = site
            .box_anchors
            .iter()
            .filter(on_side)
            .filter(in_wgsl)
            .collect();
        let unanchored_wgsl_type = !resolved.iter().any(|anchor| anchor.side == site.side)
            && self
                .referenced_type(spec)
                .is_some_and(|model| model.kind.as_str() == Some(ContractTypeKind::Wgsl.as_str()));
        let applies = !port_anchors.is_empty()
            || slot != WgslSlotInfo::default()
            || (!box_anchors.is_empty() && (spec.contains_key("mode") || unanchored_wgsl_type));
        if !applies {
            return Ok(None);
        }

        let side = self.wgsl_side(site.side);
        let anchored = if port_anchors.is_empty() {
            &box_anchors
        } else {
            &port_anchors
        };
        let candidates: IndexSet<&str> = anchored.iter().map(|a| a.file.as_str()).collect();
        let files: Vec<&WgslFile> = if candidates.is_empty() {
            side.files.values().collect()
        } else {
            candidates
                .iter()
                .filter_map(|path| side.files.get(*path))
                .collect()
        };
        if files.is_empty() {
            let detail = side
                .unavailable
                .clone()
                .unwrap_or_else(|| "WGSL Naga IR unavailable for port check".to_string());
            return Ok(Some(self.port_unchecked(port, detail)));
        }
        if let Some(dirty) = files.iter().find(|file| !file.clean) {
            let detail = dirty
                .limit_reason
                .clone()
                .unwrap_or_else(|| format!("Naga IR unavailable for {}", dirty.file_path));
            return Ok(Some(self.port_unchecked(port, detail)));
        }

        let wgsl = WgslPort {
            side: site.side,
            port,
            slot,
            anchor: port_anchors.first().copied(),
        };
        let checked = if slot.group.is_some() || slot.binding.is_some() {
            binding::check_binding_slot(self, &wgsl, &files)?
        } else {
            shader::check_shader_port(self, &wgsl, &side, &files)?
        };
        Ok(Some(checked))
    }

    /// An entry point with no source span counts when the file has no spans at all and its text
    /// declares the function, or cannot be read.
    fn is_local_entry(
        &self,
        side: FlowSide,
        file: &WgslFile,
        ep: &Located<WgslIrEntryPoint>,
    ) -> bool {
        if ep.start.is_some() {
            return true;
        }
        if file.entry_points.iter().any(|other| other.start.is_some()) {
            return false;
        }
        let Some(lines) = self.facts.lines(side, &file.file_path) else {
            return true;
        };
        pattern(&format!(
            r"(?-u:\b)fn{{s}}+{}(?-u:\b)",
            regex::escape(&ep.fact.name)
        ))
        .is_match(&lines.join("\n"))
    }

    fn record_slot(&mut self, port: &PortSpec<'_>, binding: &WgslIrBinding) {
        let slot = WgslSlotInfo {
            group: Some(f64::from(binding.group)),
            binding: Some(f64::from(binding.binding)),
            stage: None,
        };
        self.resolved_slot_by_spec.insert(port.spec.id, slot);
    }

    /// The port's result when `mode` does not fit the binding.
    fn check_mode(
        &mut self,
        port: &PortSpec<'_>,
        binding: &WgslIrBinding,
        access: Option<WgslEntryAccessMode>,
        mode: &str,
        at: &str,
        contradiction: String,
    ) -> Option<Checked> {
        let compatibility = naga_mode_compatibility(
            binding.resource_class,
            binding.storage_access,
            access,
            mode.to_string(),
        );
        match compatibility {
            NagaModeCompatibility::Compatible => None,
            NagaModeCompatibility::Contradiction => Some(self.port_fault(port, contradiction)),
            NagaModeCompatibility::Unsupported => {
                let detail = format!(
                    "port mode \"{mode}\" is unsupported by Naga {} at {at}",
                    binding.resource_class.as_str()
                );
                Some(self.port_unchecked(port, detail))
            }
        }
    }
}
