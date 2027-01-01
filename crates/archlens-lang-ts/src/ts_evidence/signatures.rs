use archlens_tsrs::{TsSession, utf16::slice_utf16};
use archlens_types::{BinaryOpKind, NodeId, SyntaxKind};
use rustc_hash::{FxHashMap, FxHashSet};

use archlens_types::ts_types::{SignatureEvidence, TypeScriptProbes};

use super::references::is_hidden_member;
use super::syntax::{function_value, is_elided_signature};

// ---------------------------------------------------------------------------
// Phase 7: Signatures & exports (`signatures.js`, `declared.js`, `exports.js`)
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub(super) struct RenderedSig {
    signature: String,
    evidence: SignatureEvidence,
}

impl RenderedSig {
    pub(super) fn signature(&self) -> &str {
        &self.signature
    }

    pub(super) fn evidence(&self) -> &SignatureEvidence {
        &self.evidence
    }
}

fn unavailable_sig(session: &mut TsSession<'_>, node: NodeId, detail: String) -> RenderedSig {
    let declared_source = session.read().node_declared_source(node);
    let location = session.node_span(node);
    RenderedSig {
        signature: format!("[Signature unavailable; declared source only] {declared_source}"),
        evidence: SignatureEvidence {
            location,
            declared_source: Some(declared_source),
            basis: "compiler".to_string(),
            status: "unavailable".to_string(),
            detail: Some(detail),
        },
    }
}

fn read_formatted(raw: Option<String>, failure: &str) -> Result<String, String> {
    let Some(text) = raw else {
        return Err(failure.to_string());
    };
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(failure.to_string());
    }
    if is_elided_signature(trimmed) {
        return Err("Compiler elided part of the signature.".to_string());
    }
    Ok(trimmed.to_string())
}

fn public_member(
    session: &mut TsSession<'_>,
    member: NodeId,
    rendered: &FxHashMap<NodeId, RenderedSig>,
) -> Option<String> {
    let mk = session.read().node_kind(member);
    if is_hidden_member(session, member)
        || matches!(
            mk,
            SyntaxKind::ClassStaticBlockDeclaration | SyntaxKind::SemicolonClassElement
        )
    {
        return None;
    }
    if mk == SyntaxKind::Constructor {
        let raw_params = session.ast().node_parameters(member);
        let mut params = Vec::new();
        for p in raw_params {
            if !is_hidden_member(session, p) {
                params.push(session.read().node_text(p));
            }
        }
        return Some(format!("constructor({})", params.join(", ")));
    }
    let name_node = session.ast().node_declaration_name(member);
    if let Some(r) = rendered.get(&member)
        && let Some(nn) = name_node
        && let Some(file) = session.ast().node_file(member)
    {
        let optional = matches!(
            mk,
            SyntaxKind::PropertyDeclaration | SyntaxKind::MethodDeclaration
        ) && session.read().node_has_question_token(member);
        let mspan = session.node_span(member);
        let nspan = session.node_span(nn);
        let head = slice_utf16(session.file_text(file), mspan.start, nspan.end).to_string();
        return Some(format!(
            "{head}{}: {}",
            if optional { "?" } else { "" },
            r.signature
        ));
    }
    if mk == SyntaxKind::PropertyDeclaration
        && let Some(init) = session.ast().node_variable_initializer(member)
        && let Some(file) = session.ast().node_file(member)
    {
        let mspan = session.node_span(member);
        let ispan = session.node_span(init);
        let raw = slice_utf16(session.file_text(file), mspan.start, ispan.start);
        return Some(raw.trim_end().trim_end_matches('=').trim_end().to_string());
    }
    Some(
        session
            .read()
            .node_declared_source(member)
            .trim_end()
            .trim_end_matches(';')
            .trim_end()
            .to_string(),
    )
}

fn declared_signature(
    session: &mut TsSession<'_>,
    node: NodeId,
    rendered: &FxHashMap<NodeId, RenderedSig>,
) -> RenderedSig {
    let location = session.node_span(node);
    let mut signature = session.read().node_declared_source(node);
    if session.read().node_kind(node).is_class_like() {
        let header = session.read().node_class_header(node);
        let members = session.ast().node_class_members(node);
        let mut rendered_members = Vec::new();
        let mut missing_start = None;
        for &m in &members {
            if let Some(text) = public_member(session, m, rendered) {
                rendered_members.push(text);
            }
            if missing_start.is_none()
                && !is_hidden_member(session, m)
                && rendered
                    .get(&m)
                    .is_some_and(|r| r.evidence.status == "unavailable")
            {
                missing_start = Some(session.node_span(m).start);
            }
        }
        signature = if rendered_members.is_empty() {
            format!("{header} {{}}")
        } else {
            format!("{header} {{ {} }}", rendered_members.join("; "))
        };
        if let Some(start) = missing_start {
            return RenderedSig {
                signature,
                evidence: SignatureEvidence {
                    location,
                    declared_source: None,
                    basis: "declared".to_string(),
                    status: "unavailable".to_string(),
                    detail: Some(format!("Unavailable member signature at {start}.")),
                },
            };
        }
    }
    RenderedSig {
        signature,
        evidence: SignatureEvidence {
            location,
            declared_source: None,
            basis: "declared".to_string(),
            status: "available".to_string(),
            detail: None,
        },
    }
}

struct SignaturePlan {
    subjects: Vec<(NodeId, NodeId)>,
    functions: Vec<NodeId>,
    inferred: Vec<NodeId>,
    classes: Vec<NodeId>,
    rendered: FxHashMap<NodeId, RenderedSig>,
}

fn classify_signature_targets(session: &mut TsSession<'_>, targets: &[NodeId]) -> SignaturePlan {
    let mut seen = FxHashSet::default();
    let mut subjects: Vec<(NodeId, NodeId)> = Vec::new();
    let mut functions: Vec<NodeId> = Vec::new();
    let mut func_seen = FxHashSet::default();
    let mut inferred: Vec<NodeId> = Vec::new();
    let mut classes: Vec<NodeId> = Vec::new();
    let mut rendered: FxHashMap<NodeId, RenderedSig> = FxHashMap::default();

    for &node in targets {
        if !seen.insert(node) {
            continue;
        }
        let nk = session.read().node_kind(node);
        if nk.is_class_like() {
            classes.push(node);
            continue;
        }
        let assigned = if nk == SyntaxKind::PropertyAssignment {
            session.ast().node_variable_initializer(node)
        } else if nk == SyntaxKind::BinaryExpression {
            session
                .ast()
                .node_binary_parts(node)
                .and_then(|(_, op, right)| (op == BinaryOpKind::Equals).then_some(right))
        } else {
            None
        };
        let fn_node = assigned
            .filter(|&a| {
                matches!(
                    session.read().node_kind(a),
                    SyntaxKind::ArrowFunction | SyntaxKind::FunctionExpression
                )
            })
            .or_else(|| function_value(session, node));

        if fn_node.is_some() || session.read().node_is_signature_declaration(node) {
            let subject = fn_node.unwrap_or(node);
            subjects.push((node, subject));
            if func_seen.insert(subject) {
                functions.push(subject);
            }
        } else if matches!(
            nk,
            SyntaxKind::VariableDeclaration
                | SyntaxKind::PropertyDeclaration
                | SyntaxKind::PropertySignature
        ) {
            if let Some(ty_node) = session.ast().node_type_annotation(node) {
                let sig = declared_signature(session, ty_node, &rendered);
                rendered.insert(node, sig);
            } else {
                inferred.push(node);
            }
        } else if assigned.is_some()
            || matches!(
                nk,
                SyntaxKind::Identifier
                    | SyntaxKind::PropertyAccessExpression
                    | SyntaxKind::ElementAccessExpression
                    | SyntaxKind::ShorthandPropertyAssignment
            )
        {
            rendered.insert(
                node,
                unavailable_sig(
                    session,
                    node,
                    "The export has no declaration signature.".to_string(),
                ),
            );
        } else {
            let sig = declared_signature(session, node, &rendered);
            rendered.insert(node, sig);
        }
    }

    SignaturePlan {
        subjects,
        functions,
        inferred,
        classes,
        rendered,
    }
}

pub(super) fn render_signatures(
    session: &mut TsSession<'_>,
    targets: &[NodeId],
    probes: &mut TypeScriptProbes,
) -> FxHashMap<NodeId, RenderedSig> {
    let SignaturePlan {
        subjects,
        functions,
        inferred,
        classes,
        mut rendered,
    } = classify_signature_targets(session, targets);

    for node in inferred {
        let span = session.node_span(node);
        let text = session.types().format_type(node);
        probes
            .type_rows
            .push(((span.file.clone(), span.start, span.end), text.clone()));
        let res = match read_formatted(Some(text), "Compiler returned no type signature.") {
            Ok(sig_text) => RenderedSig {
                signature: sig_text,
                evidence: SignatureEvidence {
                    location: span,
                    declared_source: None,
                    basis: "compiler".to_string(),
                    status: "available".to_string(),
                    detail: None,
                },
            },
            Err(detail) => unavailable_sig(session, node, detail),
        };
        rendered.insert(node, res);
    }

    let mut fn_results: FxHashMap<NodeId, RenderedSig> = FxHashMap::default();
    for subject in functions {
        let formatted = session.types().format_signature(subject);
        let res = match read_formatted(formatted, "Printer returned no signature.") {
            Ok(sig_text) => RenderedSig {
                signature: sig_text,
                evidence: SignatureEvidence {
                    location: session.node_span(subject),
                    declared_source: None,
                    basis: "compiler".to_string(),
                    status: "available".to_string(),
                    detail: None,
                },
            },
            Err(detail) => unavailable_sig(session, subject, detail),
        };
        fn_results.insert(subject, res);
    }
    for (node, subject) in subjects {
        if let Some(res) = fn_results.get(&subject).cloned() {
            rendered.insert(node, res);
        }
    }

    for node in classes {
        let sig = declared_signature(session, node, &rendered);
        rendered.insert(node, sig);
    }

    rendered
}
