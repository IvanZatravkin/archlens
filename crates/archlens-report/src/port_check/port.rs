//! One box port: which evidence checks it, and the model it becomes. Worker messages, WGSL, Rust
//! and TypeScript backings are tried in that order; a port none of them takes is `authored`, or
//! takes its declared type's verdict.

mod messages;
mod unanchored;

use archlens_core::connectors::model::FRAME_ACCESS_MODES;
use archlens_core::js;

use self::messages::{claims_structured_clone, claims_transfer};
use super::Checker;
use super::sides::TypeSource;
use crate::contract_proof::normalize_port_id;
use crate::port_types::{ResolvePortDefsInput, resolve_referenced_port_definitions};
use crate::resolution::panel_slug;
use archlens_report_model::doc::{Raw, RawMap, ReportFileError};
use archlens_report_model::js_raw::{js_string, not_a_function};
use archlens_report_model::records::{
    ArrowKind, FlowSide, PortDirection, PortModel, PortProofLevel, PortWiring, ReportTypeModel,
    ResolvedAnchor,
};

const UNWIRED_PORT_MSG: &str =
    "unwired port: no wire in this picture and no sourceTag/toTag/message boundary";

/// What a port is checked against.
pub(super) struct PortSite<'p> {
    pub side: FlowSide,
    pub picture: &'p str,
    pub box_id: String,
    /// The `context` of the box's lane, when it has a truthy one.
    pub context: Option<&'p Raw>,
    pub direction: PortDirection,
    pub box_anchors: &'p [ResolvedAnchor],
    /// The arrows that name this port.
    pub arrows: &'p [&'p RawMap],
}

/// A port being checked: everything its model repeats from the authored map.
pub(super) struct PortSpec<'p> {
    pub spec: &'p RawMap,
    pub name: &'p str,
    pub id: String,
    pub what: String,
    panel_id: String,
    direction: PortDirection,
}

impl PortSpec<'_> {
    pub fn model(
        &self,
        proof: PortProofLevel,
        detail: impl Into<String>,
        derived: Option<Raw>,
    ) -> PortModel {
        let field = |key: &str| self.spec.get(key).cloned();
        let authored = field("type");
        PortModel {
            id: self.id.clone(),
            direction: self.direction,
            name: self.name.to_string(),
            display_type: derived.clone().or_else(|| authored.clone()),
            authored_type: authored,
            derived_type: derived,
            type_ref: field("typeRef"),
            mode: field("mode"),
            slot: field("slot"),
            version: field("version"),
            source_tag: field("sourceTag"),
            to_tag: field("toTag"),
            message_id: field("message"),
            proof,
            proof_detail: detail.into(),
            panel_id: self.panel_id.clone(),
            wiring: None,
            resolved_definitions: Vec::new(),
            feedback: Vec::new(),
        }
    }
}

/// A checked port, and where its type was found when an arrow may compare it.
pub(super) struct Checked {
    pub model: PortModel,
    pub source: Option<TypeSource>,
    /// The port's only evidence is that its declared type exists.
    pub type_only: bool,
}

impl From<PortModel> for Checked {
    fn from(model: PortModel) -> Self {
        Checked {
            model,
            source: None,
            type_only: false,
        }
    }
}

impl Checker<'_, '_, '_> {
    /// A `fault` finding and the port it leaves.
    pub(super) fn port_fault(&mut self, port: &PortSpec<'_>, detail: String) -> Checked {
        self.fail(&port.what, &detail);
        port.model(PortProofLevel::Fault, detail, None).into()
    }

    /// A warning and the port it leaves `not-checked`.
    pub(super) fn port_unchecked(&mut self, port: &PortSpec<'_>, detail: String) -> Checked {
        self.warn(&port.what, &detail);
        port.model(PortProofLevel::NotChecked, detail, None).into()
    }

    /// Compares the authored `type` with `derived` and reports a verified result. `source` is kept
    /// unless the comparison faults.
    pub(super) fn port_compared(
        &mut self,
        port: &PortSpec<'_>,
        derived: String,
        proof: PortProofLevel,
        detail: String,
        source: Option<TypeSource>,
    ) -> Result<Checked, ReportFileError> {
        let compared = self.compare_authored_vs_derived(
            &port.what,
            port.spec.get("type"),
            &derived,
            proof,
            detail,
        )?;
        if compared.proof == proof {
            self.pass(&port.what, &compared.detail);
        }
        let source = source.filter(|_| compared.proof != PortProofLevel::Fault);
        let model = port.model(compared.proof, compared.detail, Some(Raw::Str(derived)));
        Ok(Checked {
            model,
            source,
            type_only: false,
        })
    }

    pub(super) fn verify_port(
        &mut self,
        site: &PortSite<'_>,
        spec: &RawMap,
        name: &str,
    ) -> Result<Checked, ReportFileError> {
        let id = normalize_port_id(spec)?;
        let (direction, slug) = match site.direction {
            PortDirection::Input => ("input", "in"),
            PortDirection::Output => ("output", "out"),
        };
        let port = PortSpec {
            spec,
            name,
            what: format!("{}/box {}.{direction}s[{id}]", site.picture, site.box_id),
            panel_id: format!(
                "{}-{}-{slug}-{}",
                site.picture,
                site.box_id,
                panel_slug(&id)
            ),
            id,
            direction: site.direction,
        };
        let mut checked = self.check_backing(site, &port)?;

        let wiring = if !site.arrows.is_empty() {
            PortWiring::Wired
        } else if names_boundary(spec)? {
            PortWiring::Boundary
        } else {
            PortWiring::Unwired
        };
        if wiring == PortWiring::Unwired {
            self.warn(&port.what, UNWIRED_PORT_MSG);
        }
        checked.model.wiring = Some(wiring);

        let wgsl = self
            .options
            .engines
            .get(site.side)
            .is_some()
            .then(|| self.wgsl_side(site.side))
            .or_else(|| self.wgsl.get(&site.side).cloned());
        let on_side = |anchors: &[ResolvedAnchor]| -> Vec<ResolvedAnchor> {
            anchors
                .iter()
                .filter(|anchor| anchor.side == site.side)
                .cloned()
                .collect()
        };
        let box_anchors = on_side(site.box_anchors);
        let port_anchors = self
            .anchors
            .get(&spec.id)
            .map_or_else(Vec::new, |anchors| on_side(anchors));
        // Definitions are looked up by the names in the truthy type texts.
        let joined = |value: &Option<Raw>| {
            let value = value.as_ref().filter(|value| value.truthy())?;
            Some(js_string(Some(value)))
        };
        let authored_type = joined(&checked.model.authored_type);
        let derived_type = joined(&checked.model.derived_type);
        checked.model.resolved_definitions =
            resolve_referenced_port_definitions(ResolvePortDefsInput {
                spec,
                authored_type: authored_type.as_deref(),
                derived_type: derived_type.as_deref(),
                referenced_type: self.referenced_type(spec),
                side: site.side,
                box_anchors: &box_anchors,
                port_anchors: &port_anchors,
                wgsl_files: wgsl.as_deref().map(|side| &side.structs),
                facts: self.facts,
                engines: &self.options.engines,
                type_models: &self.type_models,
            });
        Ok(checked)
    }

    /// The declared type a port's `typeRef` names.
    pub(super) fn referenced_type(&self, spec: &RawMap) -> Option<&ReportTypeModel> {
        let wanted = spec.get("typeRef")?.as_str()?;
        self.type_models
            .iter()
            .rev()
            .find(|model| model.id == wanted)
    }

    fn check_backing(
        &mut self,
        site: &PortSite<'_>,
        port: &PortSpec<'_>,
    ) -> Result<Checked, ReportFileError> {
        let spec = port.spec;
        // The port's own anchors are checked first, whatever then backs the port or faults it.
        let resolved = self.resolve_spec_anchors(spec, &port.what)?;
        if let Some(type_ref) = spec.get("typeRef")
            && self.referenced_type(spec).is_none()
        {
            let detail = format!(
                "typeRef \"{}\" is not declared in report types",
                js_string(Some(type_ref))
            );
            return Ok(self.port_fault(port, detail));
        }
        if let Some(mode) = spec.get("mode")
            && !mode
                .as_str()
                .is_some_and(|mode| FRAME_ACCESS_MODES.contains(&mode))
        {
            let detail = format!(
                "mode \"{}\" must be one of {}",
                js_string(Some(mode)),
                FRAME_ACCESS_MODES.join(", ")
            );
            return Ok(self.port_fault(port, detail));
        }
        if let Some(message) = spec.get("message") {
            return Ok(self.check_message_port(site, port, message));
        }

        if let Some(checked) = self.check_wgsl_port(site, port, &resolved)? {
            return Ok(checked);
        }
        if let Some(checked) = self.check_rust_port(site, port, &resolved)? {
            return Ok(checked);
        }
        if let Some(checked) = self.check_ts_port(site, port, &resolved)? {
            return Ok(checked);
        }
        self.check_unanchored_port(site, port)
    }

    fn check_message_port(
        &mut self,
        site: &PortSite<'_>,
        port: &PortSpec<'_>,
        message: &Raw,
    ) -> Checked {
        let alias = js_string(Some(message));
        let facts = self.facts;
        let Some(found) = facts
            .side(site.side)
            .messages
            .iter()
            .find(|found| Some(found.alias.as_str()) == message.as_str())
        else {
            let detail = format!("message {alias} does not exist at {}", site.side.as_str());
            return self.port_fault(port, detail);
        };
        let movement = found.link.movement.as_str();
        if let Some(context) = site.context {
            let (end, verb) = match site.direction {
                PortDirection::Output => (&found.from, "sends from"),
                PortDirection::Input => (&found.to, "delivers to"),
            };
            if let Some(end) = end.as_deref().filter(|end| !end.is_empty())
                && context.as_str() != Some(end)
            {
                let detail = format!(
                    "message {alias} {verb} {end}, not {}",
                    js_string(Some(context))
                );
                return self.port_fault(port, detail);
            }
        }
        let transfer = found.transfer.as_deref().unwrap_or_default();
        let is_transfer = movement == "transfer-request" || !transfer.is_empty();
        for arrow in site.arrows {
            let kind = arrow.get("kind").and_then(Raw::as_str);
            if kind == Some(ArrowKind::Transfer.as_str()) && !is_transfer {
                let detail = format!(
                    "transfer arrow contradicts message {alias} ({movement}, no transfer list)"
                );
                return self.port_fault(port, detail);
            }
            if kind == Some(ArrowKind::Message.as_str()) && movement == "transfer-request" {
                let detail = format!("message arrow contradicts transfer-request message {alias}");
                return self.port_fault(port, detail);
            }
        }

        let type_or_def = [
            port.spec
                .get("type")
                .filter(|value| value.truthy())
                .map(|value| js_string(Some(value))),
            self.referenced_type(port.spec)
                .map(|model| &model.definition)
                .filter(|definition| definition.truthy())
                .map(|definition| js_string(Some(definition))),
        ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" ");
        let joined_transfer = transfer.join(", ");
        if claims_structured_clone(&type_or_def) && is_transfer {
            let what_moves = found
                .transfer
                .as_ref()
                .map_or_else(|| movement.to_string(), |_| joined_transfer.clone());
            let detail = format!(
                "authored structured-clone claim contradicts message {alias} transfer ({what_moves})"
            );
            return self.port_fault(port, detail);
        }
        if claims_transfer(&type_or_def) && movement == "structured-clone-request" {
            let detail =
                format!("authored transfer claim contradicts message {alias} ({movement})");
            return self.port_fault(port, detail);
        }

        let payload = found.payload.as_deref();
        let derived = if !transfer.is_empty() {
            format!(
                "{} [transfer: {joined_transfer}]",
                payload.unwrap_or(movement)
            )
        } else {
            payload.map_or_else(
                || movement.to_string(),
                |payload| format!("{payload} ({movement})"),
            )
        };
        let detail = format!("verified against {alias} ({movement})");
        self.pass(&port.what, &detail);
        // The authored type is shown in place of the derived one.
        let mut model = port.model(
            PortProofLevel::VerifiedMessage,
            detail,
            Some(Raw::Str(derived)),
        );
        if matches!(model.authored_type, Some(ref ty) if !matches!(ty, Raw::Null)) {
            model.display_type.clone_from(&model.authored_type);
        }
        model.into()
    }

    /// Where the declared type a port names was found on this side.
    pub(super) fn referenced_source(&self, spec: &RawMap, side: FlowSide) -> Option<TypeSource> {
        let wanted = spec.get("typeRef")?.as_str()?;
        self.type_sources.get(wanted)?.get(&side).cloned()
    }
}

/// Whether a port with no wire names another boundary it crosses.
fn names_boundary(spec: &RawMap) -> Result<bool, ReportFileError> {
    for key in ["sourceTag", "toTag", "message"] {
        match spec.get(key) {
            None | Some(Raw::Null) => {}
            Some(Raw::Str(tag)) => {
                if !js::js_trim(tag).is_empty() {
                    return Ok(true);
                }
            }
            other => return Err(not_a_function(other, &format!("spec.{key}?"), "trim")),
        }
    }
    Ok(false)
}
