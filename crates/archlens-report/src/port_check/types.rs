//! The first pass: each declared contract type (`doc.types`) against the code at its anchor.

use archlens_core::util::is_source;
use archlens_types::graph::WgslPosition;

use super::sides::{TypeSource, end_line, rust_signature};
use super::{Checker, truthy};
use crate::resolution::panel_slug;
use crate::ts_assignability::TsTypeTarget;
use archlens_report_model::doc::{Raw, RawMap, ReportFileError};
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::{
    ContractTypeKind, PortProofLevel, ReportTypeModel, ResolvedAnchor,
};

/// What a type or port's anchor established.
struct Verdict {
    proof: PortProofLevel,
    detail: String,
    definition: Raw,
    authored_definition: Option<Raw>,
}

pub(super) fn span_overlaps(
    start: Option<WgslPosition>,
    end: Option<WgslPosition>,
    line: u32,
    last_line: u32,
) -> bool {
    start.is_some_and(|start| {
        start.line <= last_line && end.map_or(start.line, |end| end.line) >= line
    })
}

fn infer_kind(anchors: &[ResolvedAnchor]) -> ContractTypeKind {
    anchors
        .iter()
        .find_map(|anchor| {
            if anchor.file.ends_with(".wgsl") {
                Some(ContractTypeKind::Wgsl)
            } else if anchor.file.ends_with(".rs") {
                Some(ContractTypeKind::Rust)
            } else {
                is_source(&anchor.file).then_some(ContractTypeKind::Ts)
            }
        })
        .unwrap_or(ContractTypeKind::Authored)
}

impl Checker<'_, '_, '_> {
    pub(super) fn check_types(&mut self) -> Result<(), ReportFileError> {
        let entries: Vec<(String, Raw)> = match self.doc.root.get("types") {
            Some(Raw::Map(map)) => map
                .iter()
                .map(|(id, spec)| (id.to_string(), spec.clone()))
                .collect(),
            Some(Raw::List(list)) => (0..)
                .zip(&list.items)
                .map(|(index, spec): (usize, _)| (index.to_string(), spec.clone()))
                .collect(),
            // The entries of a string are its units, none of which is a mapping.
            Some(Raw::Str(units)) => (0..units.encode_utf16().count())
                .map(|index| (index.to_string(), Raw::Null))
                .collect(),
            _ => Vec::new(),
        };
        for (id, spec) in entries {
            match spec.as_map() {
                Some(spec) => self.check_type(&id, spec)?,
                None => self.fail(&format!("type {id}"), "type definition must be a mapping"),
            }
        }
        Ok(())
    }

    fn check_type(&mut self, id: &str, spec: &RawMap) -> Result<(), ReportFileError> {
        let what = format!("type {id}");
        let authored_label = spec.get("label").filter(|label| **label != Raw::Null);
        let label = authored_label.map_or_else(|| Raw::Str(id.to_string()), Raw::clone);
        let anchors = self.resolve_spec_anchors(spec, &what)?;
        let authored_kind = spec.get("kind").filter(|kind| **kind != Raw::Null);
        let kind = authored_kind.map_or_else(
            || Raw::Str(infer_kind(&anchors).as_str().to_string()),
            Raw::clone,
        );
        let kind_is = |wanted: ContractTypeKind| kind.as_str() == Some(wanted.as_str());
        let definition = spec.get("definition").filter(|text| **text != Raw::Null);
        let mut verdict = Verdict {
            proof: PortProofLevel::Authored,
            detail: "authored type definition (no anchor)".to_string(),
            definition: definition.map_or_else(|| label.clone(), Raw::clone),
            authored_definition: None,
        };
        if let Some(anchor) = anchors.first() {
            if kind_is(ContractTypeKind::Wgsl) || anchor.file.ends_with(".wgsl") {
                self.check_wgsl_type(&what, id, spec, anchor, &mut verdict)?;
            } else if kind_is(ContractTypeKind::Ts) || is_source(&anchor.file) {
                self.check_ts_type(&what, id, spec, &anchors, &mut verdict)?;
            } else if kind_is(ContractTypeKind::Rust) || anchor.file.ends_with(".rs") {
                self.check_rust_type(&what, id, spec, anchor, &mut verdict)?;
            }
        }
        if matches!(
            verdict.proof,
            PortProofLevel::IrWgsl | PortProofLevel::VerifiedTs | PortProofLevel::SyntacticRust
        ) {
            self.pass(&what, &verdict.detail);
        }
        let model = ReportTypeModel {
            id: id.to_string(),
            label,
            kind,
            proof: verdict.proof,
            proof_detail: verdict.detail,
            definition: verdict.definition,
            authored_definition: verdict.authored_definition,
            caption: spec
                .get("caption")
                .filter(|caption| caption.truthy())
                .cloned(),
            panel_id: format!("type-{}", panel_slug(id)),
        };
        self.type_models.push(model);
        Ok(())
    }

    fn set_type_source(&mut self, id: &str, anchor: &ResolvedAnchor, source: TypeSource) {
        self.type_sources
            .entry(id.to_string())
            .or_default()
            .insert(anchor.side, source);
    }

    /// Sets the derived definition and compares the authored one with it.
    fn derive(
        &mut self,
        what: &str,
        spec: &RawMap,
        derived: String,
        proof: PortProofLevel,
        detail: String,
        verdict: &mut Verdict,
    ) -> Result<(), ReportFileError> {
        let authored = spec.get("definition");
        let compared = self.compare_authored_vs_derived(what, authored, &derived, proof, detail)?;
        verdict.definition = Raw::Str(derived);
        verdict.proof = compared.proof;
        verdict.detail = compared.detail;
        if compared.diverged {
            verdict.authored_definition = authored.cloned();
        }
        Ok(())
    }

    fn unchecked(&mut self, what: &str, detail: String, verdict: &mut Verdict) {
        self.warn(what, &detail);
        verdict.proof = PortProofLevel::NotChecked;
        verdict.detail = detail;
    }

    fn check_wgsl_type(
        &mut self,
        what: &str,
        id: &str,
        spec: &RawMap,
        anchor: &ResolvedAnchor,
        verdict: &mut Verdict,
    ) -> Result<(), ReportFileError> {
        let side = self.wgsl_side(anchor.side);
        let authored_label = spec.get("label");
        // `spec.label ?? typeId`, compared with `===`: a label that is not text names nothing.
        let target = match authored_label {
            None | Some(Raw::Null) => Some(id),
            Some(label) => label.as_str(),
        };
        let in_wgsl = anchor.file.ends_with(".wgsl");
        let found = if in_wgsl {
            side.files.get(&anchor.file)
        } else {
            side.files.values().find(|file| {
                file.clean
                    && file
                        .structs
                        .iter()
                        .any(|found| Some(found.fact.name.as_str()) == target)
            })
        };
        let Some(file) = found.filter(|file| file.clean) else {
            let detail = found
                .and_then(|file| file.limit_reason.clone())
                .or_else(|| side.unavailable.clone())
                .unwrap_or_else(|| format!("Naga WGSL IR unavailable for {}", anchor.file));
            self.unchecked(what, detail, verdict);
            return Ok(());
        };

        let overlapping = |start, end| span_overlaps(start, end, anchor.line, anchor.end_line);
        let by_overlap = in_wgsl
            .then(|| {
                file.structs
                    .iter()
                    .find(|found| overlapping(found.start, found.end))
            })
            .flatten();
        let by_name = file
            .structs
            .iter()
            .find(|found| Some(found.fact.name.as_str()) == target);
        if let Some(found) = by_name.or(by_overlap) {
            if by_name.is_none()
                && truthy(authored_label)
                && authored_label.and_then(Raw::as_str) != Some(found.fact.name.as_str())
            {
                let detail = format!(
                    "WGSL struct at {}:{} is \"{}\", not \"{}\"",
                    anchor.file,
                    anchor.line,
                    found.fact.name,
                    js_string(authored_label)
                );
                self.fail(what, &detail);
                verdict.proof = PortProofLevel::Fault;
                verdict.detail = detail;
                return Ok(());
            }
            let fields: Vec<String> = found
                .fact
                .fields
                .iter()
                .map(|field| format!("{}: {}", field.name, field.wgsl_type))
                .collect();
            let name = &found.fact.name;
            return self.derive(
                what,
                spec,
                format!("struct {name} {{ {} }}", fields.join("; ")),
                PortProofLevel::IrWgsl,
                format!("verified WGSL struct {name} via Naga IR"),
                verdict,
            );
        }

        let Some(binding) = file
            .bindings
            .iter()
            .find(|binding| overlapping(binding.start, binding.end))
        else {
            let detail = format!(
                "no WGSL struct or binding matched at {}:{}",
                anchor.file, anchor.line
            );
            self.unchecked(what, detail, verdict);
            return Ok(());
        };
        let fact = &binding.fact;
        let derived = match &fact.struct_name {
            Some(name) if !name.is_empty() && *name != fact.wgsl_type => {
                format!("{} ({name})", fact.wgsl_type)
            }
            _ => fact.wgsl_type.clone(),
        };
        self.derive(
            what,
            spec,
            derived,
            PortProofLevel::IrWgsl,
            "verified WGSL binding type via Naga IR".to_string(),
            verdict,
        )?;
        if verdict.proof != PortProofLevel::Fault {
            let source = TypeSource::WgslBinding(Box::new(binding.clone()));
            self.set_type_source(id, anchor, source);
        }
        Ok(())
    }

    fn check_ts_type(
        &mut self,
        what: &str,
        id: &str,
        spec: &RawMap,
        anchors: &[ResolvedAnchor],
        verdict: &mut Verdict,
    ) -> Result<(), ReportFileError> {
        let Some((anchor, rest)) = anchors.split_first() else {
            return Ok(());
        };
        let authored_label = spec.get("label");
        let named = match authored_label {
            None | Some(Raw::Null) => Some(id),
            Some(label) => label.as_str(),
        };
        let label = match authored_label {
            None | Some(Raw::Null) => id.to_string(),
            label => js_string(label),
        };
        let file = self.ts.file(anchor.side, &anchor.file);
        let declarations = self.ts.declarations(anchor.side, &anchor.file);
        let node = self
            .ts
            .symbol(anchor.side, anchor.symbol.as_deref())
            .or_else(|| {
                declarations.iter().copied().find(|node| {
                    node.location.line <= anchor.line
                        && node.location.end_line >= anchor.end_line
                        && Some(node.name.as_str()) == named
                })
            })
            .or_else(|| {
                declarations.iter().copied().find(|node| {
                    node.location.line == anchor.line && node.location.end_line == anchor.end_line
                })
            });
        let export = file.and_then(|file| file.exports.get(&label));
        if let Some(None) = export {
            let detail = format!("TS signature unavailable for \"{label}\"");
            self.unchecked(what, detail, verdict);
            return Ok(());
        }
        let exported = export
            .and_then(|export| export.clone())
            .filter(|text| !text.is_empty());
        let has_export_signature = exported.is_some();
        let derived = exported.or_else(|| {
            node.map(|node| node.signature.clone())
                .filter(|text| !text.is_empty())
        });
        let Some(derived) = derived else {
            let detail = format!(
                "no TS signature extracted at {}:{}",
                anchor.file, anchor.line
            );
            self.unchecked(what, detail, verdict);
            return Ok(());
        };
        self.derive(
            what,
            spec,
            derived,
            PortProofLevel::VerifiedTs,
            format!("verified TS type/signature in {}", anchor.file),
            verdict,
        )?;
        if verdict.proof == PortProofLevel::Fault {
            return Ok(());
        }
        let name = match node {
            Some(node) if !has_export_signature => node.name.clone(),
            _ => label,
        };
        let target = |anchor: &ResolvedAnchor, line: u32, end_line: u32| {
            TypeSource::Ts(TsTypeTarget {
                file: anchor.file.clone(),
                line,
                end_line,
                name: name.clone(),
            })
        };
        let line = node.map_or(anchor.line, |node| node.location.line);
        let last = node.map_or(anchor.end_line, |node| node.location.end_line);
        self.set_type_source(id, anchor, target(anchor, line, last));
        for extra in rest {
            let taken = self
                .type_sources
                .get(id)
                .is_some_and(|sides| sides.contains_key(&extra.side));
            if is_source(&extra.file) && !taken {
                self.set_type_source(id, extra, target(extra, extra.line, extra.end_line));
            }
        }
        Ok(())
    }

    fn check_rust_type(
        &mut self,
        what: &str,
        id: &str,
        spec: &RawMap,
        anchor: &ResolvedAnchor,
        verdict: &mut Verdict,
    ) -> Result<(), ReportFileError> {
        let side = self.rust_side(anchor.side);
        if side.unavailable.is_some() || side.parse_error_files.contains(&anchor.file) {
            let detail = side
                .unavailable
                .clone()
                .unwrap_or_else(|| format!("Rust parse limit in {}", anchor.file));
            self.unchecked(what, detail, verdict);
            return Ok(());
        }
        let signature = side
            .declarations
            .get(&anchor.file)
            .and_then(|found| {
                found.iter().find(|entity| {
                    entity.location.line <= anchor.end_line && end_line(entity) >= anchor.line
                })
            })
            .and_then(rust_signature);
        let Some(signature) = signature else {
            let detail = format!("no Rust signature at {}:{}", anchor.file, anchor.line);
            self.unchecked(what, detail, verdict);
            return Ok(());
        };
        self.derive(
            what,
            spec,
            signature.to_string(),
            PortProofLevel::SyntacticRust,
            format!("verified Rust signature in {}", anchor.file),
            verdict,
        )?;
        if verdict.proof != PortProofLevel::Fault {
            self.set_type_source(id, anchor, TypeSource::Rust);
        }
        Ok(())
    }
}
