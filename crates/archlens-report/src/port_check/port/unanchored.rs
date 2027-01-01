//! A port without its own anchor: `authored`, or its declared type's verdict.

use super::super::{Checker, not_signature_text};
use super::{Checked, PortSite, PortSpec};
use archlens_report_model::doc::ReportFileError;
use archlens_report_model::records::PortProofLevel;

impl Checker<'_, '_, '_> {
    pub(super) fn check_unanchored_port(
        &mut self,
        site: &PortSite<'_>,
        port: &PortSpec<'_>,
    ) -> Result<Checked, ReportFileError> {
        let Some(referenced) = self.referenced_type(port.spec).cloned() else {
            return Ok(port
                .model(
                    PortProofLevel::Authored,
                    "authored port (no verification anchor)",
                    None,
                )
                .into());
        };
        let source = self.referenced_source(port.spec, site.side);
        if referenced.proof == PortProofLevel::Fault {
            let detail = format!("referenced type \"{}\" failed verification", referenced.id);
            return Ok(port
                .model(PortProofLevel::Fault, detail, Some(referenced.definition))
                .into());
        }
        if let Some(authored) = port.spec.get("type") {
            // An authored definition need not be text; the scanners raise on it.
            let Some(definition) = referenced.definition.as_str() else {
                return Err(not_signature_text(&referenced.definition));
            };
            let compared = self.compare_authored_vs_derived(
                &port.what,
                Some(authored),
                definition,
                referenced.proof,
                format!("matched declared type \"{}\"", referenced.id),
            )?;
            let source = source.filter(|_| compared.proof != PortProofLevel::Fault);
            let model = port.model(compared.proof, compared.detail, Some(referenced.definition));
            return Ok(Checked {
                model,
                source,
                type_only: true,
            });
        }
        let mut model = port.model(referenced.proof, referenced.proof_detail, None);
        model.display_type = Some(referenced.label);
        Ok(Checked {
            model,
            source,
            type_only: true,
        })
    }
}
