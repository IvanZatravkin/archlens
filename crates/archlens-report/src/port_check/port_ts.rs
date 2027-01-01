//! A port backed by Rust (syntactic signatures) or by TypeScript (module exports and captured
//! declarations).

use archlens_core::SourceNode;
use archlens_core::util::is_source;

use super::Checker;
use super::port::{Checked, PortSite, PortSpec};
use super::sides::{TypeSource, end_line, rust_signature};
use crate::ts_assignability::TsTypeTarget;
use archlens_report_model::doc::{Raw, ReportFileError};
use archlens_report_model::records::{FlowSide, PortDirection, PortProofLevel, ResolvedAnchor};

impl Checker<'_, '_, '_> {
    /// `None` when the port has no Rust anchor, or its declared type speaks for it instead of
    /// the function at the anchor.
    pub(super) fn check_rust_port(
        &mut self,
        site: &PortSite<'_>,
        port: &PortSpec<'_>,
        resolved: &[ResolvedAnchor],
    ) -> Result<Option<Checked>, ReportFileError> {
        let name = port.name;
        let Some(anchor) = resolved
            .iter()
            .find(|anchor| anchor.side == site.side && anchor.file.ends_with(".rs"))
        else {
            return Ok(None);
        };
        let side = self.rust_side(site.side);
        if side.unavailable.is_some() || side.parse_error_files.contains(&anchor.file) {
            let detail = side
                .unavailable
                .clone()
                .unwrap_or_else(|| format!("Rust parse limit in {}", anchor.file));
            return Ok(Some(self.port_unchecked(port, detail)));
        }
        let mut functions: Vec<_> = side
            .declarations
            .get(&anchor.file)
            .into_iter()
            .flatten()
            .filter(|entity| {
                entity.location.line <= anchor.end_line
                    && end_line(entity) >= anchor.line
                    && entity.subkind.as_deref() == Some("function")
            })
            .collect();
        // Innermost first.
        functions
            .sort_by_key(|entity| i64::from(end_line(entity)) - i64::from(entity.location.line));
        let named = functions.iter().copied().find(|entity| {
            entity.name.as_deref() == Some(name) || entity.qualified_name.as_deref() == Some(name)
        });
        let declaration = named.or_else(|| functions.first().copied());
        let declared = declaration
            .and_then(|entity| entity.name.as_deref())
            .filter(|declared| !declared.is_empty());
        if self.referenced_type(port.spec).is_some()
            && (declaration.is_none() || (declared.is_some() && named.is_none()))
        {
            return Ok(None);
        }
        let Some(declaration) = declaration else {
            let detail = format!(
                "no Rust fn declaration found at {}:{}",
                anchor.file, anchor.line
            );
            return Ok(Some(self.port_unchecked(port, detail)));
        };
        if let Some(declared) = declared
            && named.is_none()
        {
            let line = declaration.location.line;
            let on_symbol = anchor.symbol.as_ref().is_some_and(|id| !id.is_empty());
            if anchor.line == line || on_symbol {
                let detail = format!(
                    "Rust fn at {}:{line} is \"{declared}\", contradicting \"{name}\"",
                    anchor.file
                );
                return Ok(Some(self.port_fault(port, detail)));
            }
            if site.direction == PortDirection::Output {
                let detail = format!(
                    "no Rust fn named \"{name}\" at {}:{}",
                    anchor.file, anchor.line
                );
                return Ok(Some(self.port_unchecked(port, detail)));
            }
        }
        let shown = declaration.name.as_deref().unwrap_or(name);
        let Some(signature) = rust_signature(declaration) else {
            let detail = format!("Rust signature unavailable for {shown}");
            return Ok(Some(self.port_unchecked(port, detail)));
        };
        self.port_compared(
            port,
            signature.to_string(),
            PortProofLevel::SyntacticRust,
            format!("verified Rust fn \"{shown}\" signature"),
            Some(TypeSource::Rust),
        )
        .map(Some)
    }

    /// A TypeScript anchor on the port, or, for an output with no declared type, on its box.
    /// `None` when there is neither, or the anchor establishes nothing.
    pub(super) fn check_ts_port(
        &mut self,
        site: &PortSite<'_>,
        port: &PortSpec<'_>,
        resolved: &[ResolvedAnchor],
    ) -> Result<Option<Checked>, ReportFileError> {
        let (spec, name, flow) = (port.spec, port.name, site.side);
        let in_script = |anchor: &&ResolvedAnchor| anchor.side == flow && is_source(&anchor.file);
        let own = resolved.iter().find(in_script);
        let referenced = self.referenced_type(spec).is_some();
        let from_box = site.direction == PortDirection::Output && !referenced;
        let Some(anchor) =
            own.or_else(|| site.box_anchors.iter().find(in_script).filter(|_| from_box))
        else {
            return Ok(None);
        };
        let referenced_source = self
            .referenced_source(spec, flow)
            .filter(|source| matches!(source, TypeSource::Ts(_)));
        let file = anchor.file.as_str();
        let info = self.ts.file(flow, file);
        let clean = info.is_some() && self.ts_file_is_clean(flow, file);
        let owned_symbol = own
            .and_then(|own| own.symbol.as_deref())
            .filter(|symbol| !symbol.is_empty());
        let export_checked = (from_box && own.is_none()) || owned_symbol.is_some();
        let symbol = self.ts.symbol(flow, owned_symbol);
        let declarations = self.ts.declarations(flow, file);
        let node = ts_declaration_for_anchor(symbol, own, declarations, name);
        let export = info.and_then(|info| info.exports.get(name));

        if let Some(symbol) = symbol.filter(|symbol| symbol.kind != "file")
            && !ts_node_named(symbol, name)
            && !(export.is_some() && symbol.exported)
            && spec.get("type").and_then(Raw::as_str) != Some(symbol.name.as_str())
        {
            let detail = format!(
                "TS symbol at {}:{} is \"{}\", contradicting \"{name}\"",
                symbol.file, symbol.location.line, symbol.name
            );
            return Ok(Some(self.port_fault(port, detail)));
        }

        let exported_symbol = symbol.filter(|symbol| symbol.exported);
        let requires_export = (from_box && own.is_none()) || exported_symbol.is_some();
        if requires_export
            && clean
            && let Some(info) = info
            && export.is_none()
            && !exported_symbol.is_some_and(|symbol| info.exports.contains_key(&symbol.name))
        {
            let detail = format!(
                "export \"{name}\" does not exist in {file} at {}",
                flow.as_str()
            );
            return Ok(Some(self.port_fault(port, detail)));
        }

        if let Some(None) = export {
            let detail = format!("TS export signature unavailable for \"{name}\" in {file}");
            return Ok(Some(self.port_unchecked(port, detail)));
        }
        let export_signature = export
            .and_then(Option::as_deref)
            .filter(|signature| !signature.is_empty());
        let mut derived = export_signature;
        if derived.is_none()
            && let Some(node) = node
        {
            let unavailable = node
                .signature_evidence
                .iter()
                .flatten()
                .any(|evidence| evidence.status == "unavailable");
            if unavailable && node.signature.is_empty() {
                let detail = format!("TS signature unavailable for \"{}\"", node.name);
                return Ok(Some(self.port_unchecked(port, detail)));
            }
            derived = Some(node.signature.as_str()).filter(|signature| !signature.is_empty());
        }

        let at_anchor = |name: String, line: u32, end_line: u32| {
            TypeSource::Ts(TsTypeTarget {
                file: file.to_string(),
                line,
                end_line,
                name,
            })
        };
        let line = node.map_or(anchor.line, |node| node.location.line);
        let last = node.map_or(anchor.end_line, |node| node.location.end_line);

        let Some(derived) = derived else {
            if !clean && export_checked {
                let detail = format!("TS file {file} was not cleanly collected");
                return Ok(Some(self.port_unchecked(port, detail)));
            }
            if own.is_some() && !referenced && !(requires_export && export.is_some()) {
                let detail =
                    format!("anchored TS lines in {file} have no single declaration signature");
                return Ok(Some(self.port_unchecked(port, detail)));
            }
            // An export recorded with an empty signature.
            if export.is_some() {
                let detail = format!("export \"{name}\" exists in {file}");
                self.pass(&port.what, &detail);
                let source =
                    referenced_source.unwrap_or_else(|| at_anchor(name.to_string(), line, last));
                let model = port.model(PortProofLevel::VerifiedTs, detail, None);
                return Ok(Some(Checked {
                    model,
                    source: Some(source),
                    type_only: false,
                }));
            }
            return Ok(None);
        };

        let source = referenced_source.or_else(|| {
            if export_signature.is_some() {
                Some(at_anchor(name.to_string(), line, last))
            } else {
                node.map(|node| at_anchor(node.name.clone(), line, last))
            }
        });
        self.port_compared(
            port,
            derived.to_string(),
            PortProofLevel::VerifiedTs,
            format!("verified TS export/declaration \"{name}\" in {file}"),
            source,
        )
        .map(Some)
    }

    fn ts_file_is_clean(&self, side: FlowSide, file: &str) -> bool {
        let review = &self.facts.data.review;
        let (sources, meta) = match side {
            FlowSide::Base => (&review.sources.base, &review.base),
            FlowSide::Head => (&review.sources.head, &review.head),
        };
        sources.contains_key(file)
            && !meta.diagnostics.iter().any(|diagnostic| {
                diagnostic
                    .strip_prefix(file)
                    .is_some_and(|rest| rest.starts_with(':'))
            })
    }
}

fn ts_declaration_for_anchor<'a>(
    symbol: Option<&'a SourceNode>,
    own: Option<&ResolvedAnchor>,
    declarations: &[&'a SourceNode],
    name: &str,
) -> Option<&'a SourceNode> {
    symbol.or_else(|| match own {
        Some(own) => declarations
            .iter()
            .copied()
            .find(|node| {
                node.location.line <= own.end_line
                    && node.location.end_line >= own.line
                    && ts_node_named(node, name)
            })
            .or_else(|| {
                declarations.iter().copied().find(|node| {
                    node.location.line == own.line && node.location.end_line == own.end_line
                })
            }),
        None => declarations
            .iter()
            .copied()
            .find(|node| node.exported && ts_node_named(node, name)),
    })
}

fn ts_node_named(node: &SourceNode, name: &str) -> bool {
    node.name == name || node.qualified_name == name
}
