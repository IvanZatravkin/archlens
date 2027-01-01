//! The type verdict of an arrow that joins two checked ports.

use std::sync::LazyLock;

use archlens_types::graph::{WgslIrBinding, WgslIrEntryPoint, WgslResourceClass, WgslStage};
use regex::Regex;

use super::arrows::{Pair, TsAnswers, same_present};
use super::port::Checked;
use super::sides::TypeSource;
use super::{Checker, types_match_raw};
use crate::contract_proof::wgsl_texture_scalar;
use crate::ts_assignability::TsAssignabilityOutcome;
use archlens_report_model::contract_proof::worst_proof;
use archlens_report_model::doc::{Raw, ReportFileError};
use archlens_report_model::js_raw::{js_string, strict_eq};
use archlens_report_model::records::{ArrowTypeCheck, PortProofLevel};
use archlens_report_model::text_scan::pattern;

#[derive(Clone, Copy)]
enum WgslSource<'a> {
    Binding(&'a WgslIrBinding),
    Entry(&'a WgslIrEntryPoint),
}

impl<'a> WgslSource<'a> {
    fn of(source: Option<&'a TypeSource>) -> Option<Self> {
        match source? {
            TypeSource::WgslBinding(binding) => Some(Self::Binding(&binding.fact)),
            TypeSource::WgslEntry(entry) => Some(Self::Entry(&entry.fact)),
            TypeSource::Ts(_) | TypeSource::Rust => None,
        }
    }

    fn texture(self) -> Option<&'a WgslIrBinding> {
        match self {
            Self::Binding(b)
                if matches!(
                    b.resource_class,
                    WgslResourceClass::SampledTexture | WgslResourceClass::StorageTexture
                ) =>
            {
                Some(b)
            }
            _ => None,
        }
    }

    fn sampler(self) -> Option<&'a WgslIrBinding> {
        match self {
            Self::Binding(b) if b.resource_class == WgslResourceClass::Sampler => Some(b),
            _ => None,
        }
    }
}

/// The type a fragment entry writes: location 0, else its only location or only output.
fn fragment_output(entry: &WgslIrEntryPoint) -> Option<&str> {
    static LOCATION: LazyLock<Regex> =
        LazyLock::new(|| pattern(r"(?i-u:location)\({s}*[0-9]+{s}*\)"));
    static FIRST: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i-u:location)\({s}*0{s}*\)"));
    if entry.stage != WgslStage::Fragment {
        return None;
    }
    let matching = |re: &Regex, binding: &Option<String>| {
        binding.as_deref().is_some_and(|text| re.is_match(text))
    };
    let located: Vec<_> = entry
        .outputs
        .iter()
        .filter(|io| matching(&LOCATION, &io.binding))
        .collect();
    let chosen = located
        .iter()
        .copied()
        .find(|io| matching(&FIRST, &io.binding))
        .or_else(|| (located.len() == 1).then(|| located[0]))
        .or_else(|| (entry.outputs.len() == 1).then(|| &entry.outputs[0]))?;
    Some(&chosen.wgsl_type)
}

fn fragment_scalar(wgsl_type: &str) -> Option<&'static str> {
    static SCALAR: LazyLock<Regex> = LazyLock::new(|| {
        pattern(r"^(?:vec[234]{s}*<{s}*(f32|f16|u32|i32){s}*>|(f32|f16|u32|i32))$")
    });
    let found = SCALAR.captures(archlens_core::js::js_trim(wgsl_type))?;
    Some(match found.get(1).or_else(|| found.get(2))?.as_str() {
        "u32" => "u32",
        "i32" => "i32",
        _ => "f32",
    })
}

fn judged(proof: PortProofLevel, detail: String, out: &str, inn: &str) -> ArrowTypeCheck {
    ArrowTypeCheck {
        proof,
        detail,
        out_type: Some(Raw::Str(out.to_string())),
        in_type: Some(Raw::Str(inn.to_string())),
        convert: None,
    }
}

/// Naga's texture and sampler rules; `None` when they do not cover the pair.
fn wgsl_pair(out: WgslSource<'_>, inn: WgslSource<'_>) -> Option<ArrowTypeCheck> {
    let mismatch = out
        .sampler()
        .zip(inn.texture())
        .or_else(|| out.texture().zip(inn.sampler()));
    if let Some((from, to)) = mismatch {
        let detail = format!(
            "WGSL resource mismatch: {} ({}) into {} ({})",
            from.wgsl_type,
            from.resource_class.as_str(),
            to.wgsl_type,
            to.resource_class.as_str()
        );
        return Some(judged(
            PortProofLevel::Fault,
            detail,
            &from.wgsl_type,
            &to.wgsl_type,
        ));
    }

    let consumed = inn.texture()?.wgsl_type.as_str();
    let wanted = wgsl_texture_scalar(consumed);
    let (produced, scalar, subject, from_fragment) = match out {
        WgslSource::Entry(entry) if entry.stage == WgslStage::Fragment => {
            let produced = fragment_output(entry)?;
            (produced, fragment_scalar(produced), "fragment output", true)
        }
        _ => {
            let produced = out.texture()?.wgsl_type.as_str();
            (produced, wgsl_texture_scalar(produced), "texture", false)
        }
    };
    let (scalar, wanted) = (scalar?, wanted?);
    Some(if scalar == wanted {
        let detail = format!("WGSL {subject} {produced} matches {consumed} ({scalar})");
        judged(PortProofLevel::IrWgsl, detail, produced, consumed)
    } else {
        let subject = if from_fragment {
            "fragment output "
        } else {
            ""
        };
        let detail = format!(
            "WGSL scalar mismatch: {subject}{produced} ({scalar}) into {consumed} ({wanted})"
        );
        judged(PortProofLevel::Fault, detail, produced, consumed)
    })
}

fn language(port: &Checked) -> Option<&'static str> {
    match &port.source {
        Some(TypeSource::Ts(_)) => Some("ts"),
        Some(TypeSource::WgslBinding(_) | TypeSource::WgslEntry(_)) => Some("wgsl"),
        Some(TypeSource::Rust) => Some("rust"),
        None => port.model.message_id.as_ref().map(|_| "message"),
    }
}

fn unchecked_pair_verdict(
    out: &Checked,
    inn: &Checked,
    out_type: Option<&Raw>,
    in_type: Option<&Raw>,
    shown: &impl Fn(PortProofLevel, String) -> ArrowTypeCheck,
) -> ArrowTypeCheck {
    let (out_language, in_language) = (language(out), language(inn));
    let detail = match (out_language, in_language) {
        (Some(a), Some(b)) if a != b => {
            format!("cross-language boundary ({a} -> {b}); types not checked")
        }
        _ if out_type.is_none() || in_type.is_none() => {
            "port type missing on one or both endpoints".to_string()
        }
        (Some(only), None) | (None, Some(only)) => {
            format!("only one endpoint has a verified {only} type source; types not checked")
        }
        _ => "port types not checked".to_string(),
    };
    shown(PortProofLevel::NotChecked, detail)
}

impl Checker<'_, '_, '_> {
    fn rust_pair_verdict(
        &self,
        out: &archlens_report_model::records::PortModel,
        inn: &archlens_report_model::records::PortModel,
        summary: &str,
        shown: &impl Fn(PortProofLevel, String) -> ArrowTypeCheck,
    ) -> Result<ArrowTypeCheck, ReportFileError> {
        let signature = |port: &archlens_report_model::records::PortModel| {
            port.derived_type.clone().or_else(|| {
                let wanted = port.type_ref.as_ref()?.as_str()?;
                let found = self.type_models.iter().rev().find(|m| m.id == wanted)?;
                Some(found.definition.clone())
            })
        };
        let (proof, detail) = match (signature(out), signature(inn)) {
            (Some(a), Some(b)) if types_match_raw(&a, &b)? => (
                PortProofLevel::SyntacticRust,
                format!("syntactic (Rust): signatures match ({summary})"),
            ),
            (Some(_), Some(_)) => (
                PortProofLevel::NotChecked,
                "Rust syntactic signatures differ (not a compiler proof)".to_string(),
            ),
            _ => (
                PortProofLevel::NotChecked,
                "Rust signature missing on one or both ports".to_string(),
            ),
        };
        Ok(shown(proof, detail))
    }

    pub(super) fn evaluate_pair(
        &self,
        pair: &Pair,
        answers: &TsAnswers,
    ) -> Result<ArrowTypeCheck, ReportFileError> {
        let (out, inn) = (&pair.out_port.model, &pair.in_port.model);
        let (out_type, in_type) = (out.display_type.as_ref(), inn.display_type.as_ref());
        let shown = |proof: PortProofLevel, detail: String| ArrowTypeCheck {
            proof,
            detail,
            out_type: out_type.cloned(),
            in_type: in_type.cloned(),
            convert: None,
        };
        let from = format!("{}.{}", pair.from_box, out.id);
        let to = format!("{}.{}", pair.to_box, inn.id);
        let summary = format!("{from} -> {to}");
        let fault = PortProofLevel::Fault;

        if out.proof == fault || inn.proof == fault {
            let failed = if out.proof == fault && inn.proof == fault {
                format!("both {from} and {to}")
            } else if out.proof == fault {
                from
            } else {
                to
            };
            return Ok(shown(
                fault,
                format!("endpoint port verification failed ({failed})"),
            ));
        }
        if !pair.convert.is_empty() {
            let mut check = shown(
                PortProofLevel::Authored,
                format!("authored conversion: {}", pair.convert),
            );
            check.convert = Some(pair.convert.clone());
            return Ok(check);
        }
        if same_present(&out.message_id, &inn.message_id) {
            let message = pair.message_id.as_deref().unwrap_or("undefined");
            return Ok(shown(
                worst_proof(&[out.proof, inn.proof]),
                format!("message channel matched ({message}: {summary})"),
            ));
        }
        if let Some(type_ref) = &out.type_ref
            && same_present(&out.type_ref, &inn.type_ref)
        {
            let type_ref = js_string(Some(type_ref));
            let message = PortProofLevel::VerifiedMessage;
            if out.proof == message || inn.proof == message {
                return Ok(shown(
                    PortProofLevel::NotChecked,
                    format!("message proof requires matching IDs on both endpoints ({summary})"),
                ));
            }
            return Ok(shown(
                worst_proof(&[out.proof, inn.proof]),
                format!("port typeRef matched ({type_ref}: {summary})"),
            ));
        }

        let (out_source, in_source) = (&pair.out_port.source, &pair.in_port.source);
        if let (Some(TypeSource::Ts(_)), Some(TypeSource::Ts(_))) = (out_source, in_source) {
            return Ok(ts_verdict(pair, answers, &shown));
        }
        let wgsl = WgslSource::of(out_source.as_ref()).zip(WgslSource::of(in_source.as_ref()));
        if let Some((produced, consumed)) = wgsl {
            return Ok(wgsl_pair(produced, consumed).unwrap_or_else(|| {
                shown(
                    PortProofLevel::NotChecked,
                    "WGSL port pair not checked by Naga texture/sampler rules".to_string(),
                )
            }));
        }
        if let (Some(TypeSource::Rust), Some(TypeSource::Rust)) = (out_source, in_source) {
            return self.rust_pair_verdict(out, inn, &summary, &shown);
        }
        if let (Some(a), Some(b)) = (&out.type_ref, &inn.type_ref)
            && !strict_eq(Some(a), Some(b))
        {
            let (a, b) = (js_string(Some(a)), js_string(Some(b)));
            return Ok(shown(
                fault,
                format!("port typeRef mismatch: {from} ({a}) -> {to} ({b})"),
            ));
        }
        let authored = PortProofLevel::Authored;
        if out_source.is_none()
            && in_source.is_none()
            && out.proof == authored
            && inn.proof == authored
            && let (Some(a), Some(b)) = (out_type, in_type)
        {
            return Ok(if types_match_raw(a, b)? {
                shown(authored, format!("authored port types match ({summary})"))
            } else {
                let (a, b) = (js_string(Some(a)), js_string(Some(b)));
                shown(
                    PortProofLevel::NotChecked,
                    format!("authored port types differ ({a} -> {b})"),
                )
            });
        }

        Ok(unchecked_pair_verdict(
            &pair.out_port,
            &pair.in_port,
            out_type,
            in_type,
            &shown,
        ))
    }
}

fn ts_verdict(
    pair: &Pair,
    answers: &TsAnswers,
    shown: &impl Fn(PortProofLevel, String) -> ArrowTypeCheck,
) -> ArrowTypeCheck {
    let unchecked = |detail: String| shown(PortProofLevel::NotChecked, detail);
    if answers.unavailable {
        return unchecked("TypeScript assignability checker unavailable".to_string());
    }
    match answers.outcomes.get(&pair.key) {
        None => unchecked("TypeScript assignability check returned no outcome".to_string()),
        Some(TsAssignabilityOutcome::NotChecked { detail, .. }) => {
            unchecked(format!("TypeScript assignability: {detail}"))
        }
        Some(TsAssignabilityOutcome::Assignable {
            source_type,
            target_type,
            identical,
            ..
        }) => {
            let detail = if *identical {
                format!("verified (TypeScript): identical type {source_type}")
            } else {
                format!("verified (TypeScript): {source_type} is assignable to {target_type}")
            };
            judged(PortProofLevel::VerifiedTs, detail, source_type, target_type)
        }
        Some(TsAssignabilityOutcome::NotAssignable {
            source_type,
            target_type,
            ..
        }) => {
            let detail = format!(
                "TypeScript type mismatch: {source_type} is not assignable to {target_type}"
            );
            judged(PortProofLevel::Fault, detail, source_type, target_type)
        }
    }
}
