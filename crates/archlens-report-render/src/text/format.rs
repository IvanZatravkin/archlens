use archlens_core::js::{json_stringify, utf16_slice};
use indexmap::IndexMap;
use serde_json::Value;

use crate::report_footer::FooterMeta;
use crate::text_ledger::{Panels, at_code, printed_value, tag};
use archlens_report_model::changes::line_limit;
use archlens_report_model::doc::{Raw, ReportFileError};
use archlens_report_model::js_raw::{
    inline, js_string, not_a_function, or_undefined, raw_truthy, strict_eq, truthy,
};
use archlens_report_model::model::beside_label;
use archlens_report_model::model::{
    ArrowKind, ElementKind, FeedbackItem, FindingLevel, Movement, PortBundleSummary, ReportElement,
    ReportFinding, ReportLane, ReportModel, ReportTypeModel, ResolvedPortTypeDef,
    StrictArrowCounts, UncoveredFile,
};
use archlens_report_model::records::SyntacticLanguage;

pub(super) type Boxes<'a> = IndexMap<&'a str, &'a ReportElement>;

fn format_port_type(text: &str) -> String {
    if text.contains(['\n', '\r']) {
        json_stringify(&Value::from(text))
    } else {
        text.to_string()
    }
}

/// `formatPortType` of an authored value: only strings and lists have `includes`.
pub(super) fn format_port_value(value: &Raw) -> Result<String, ReportFileError> {
    match value {
        Raw::Str(text) => Ok(format_port_type(text)),
        Raw::List(list) => {
            let mut items = list.items.iter();
            Ok(if items.any(|i| matches!(i.as_str(), Some("\n" | "\r"))) {
                json_stringify(&serde_json::to_value(value).unwrap_or_default())
            } else {
                js_string(Some(value))
            })
        }
        _ => Err(not_a_function(Some(value), "s", "includes")),
    }
}

/// The left side of `??`: neither `undefined` nor `null`.
pub(super) fn defined(value: &Option<Raw>) -> Option<&Raw> {
    value.as_ref().filter(|v| **v != Raw::Null)
}

/// `inline` of an authored value, which only a string has `replace` for.
pub(super) fn inline_value(value: &Raw) -> Result<String, ReportFileError> {
    match value {
        Raw::Str(text) => Ok(inline(text)),
        _ => Err(not_a_function(Some(value), "s", "replace")),
    }
}

/// The ledger check collapses the spaces of some authored values, which only a string can do.
pub(super) fn require_collapsible(value: Option<&Raw>) -> Result<(), ReportFileError> {
    value
        .filter(|v| v.truthy())
        .map_or(Ok(()), |v| inline_value(v).map(drop))
}

/// The authored definition of a type, when it differs from the one shown.
pub(super) fn differing_definition(t: &ReportTypeModel) -> Option<&Raw> {
    let authored = t.authored_definition.as_ref();
    authored.filter(|a| !strict_eq(Some(a), Some(&t.definition)))
}

pub(super) fn ref_type_key(def: &ResolvedPortTypeDef) -> Result<String, ReportFileError> {
    Ok(format!(
        "{}\0{}\0{}\0{}",
        printed_value(&def.name),
        printed_value(&def.kind),
        def.source.as_deref().unwrap_or(""),
        inline_value(&def.definition)?
    ))
}

pub(super) fn ref_type_head(def: &ResolvedPortTypeDef) -> String {
    let (name, kind) = (printed_value(&def.name), printed_value(&def.kind));
    match truthy(&def.source) {
        Some(source) => format!("{name} ({kind}, {source})"),
        None => format!("{name} ({kind})"),
    }
}

pub(super) fn uses_types(definitions: &[ResolvedPortTypeDef]) -> String {
    let heads: Vec<String> = definitions.iter().map(ref_type_head).collect();
    format!("uses types: {}", heads.join(", "))
}

/// The authored definition of a referenced type, when it differs from the one shown.
pub(super) fn differing_referenced_definition(def: &ResolvedPortTypeDef) -> Option<&Raw> {
    raw_truthy(&def.authored_definition).filter(|a| !strict_eq(Some(a), Some(&def.definition)))
}

/// One line per finding, then a verdict line.
pub fn render_findings_text(findings: &[ReportFinding]) -> String {
    let of = |level: FindingLevel| findings.iter().filter(move |f| f.level == level).count();
    let fails = of(FindingLevel::Fail);
    let warns = of(FindingLevel::Warn);
    let unknowns: Vec<&ReportFinding> = findings
        .iter()
        .filter(|f| f.level == FindingLevel::Unknown)
        .collect();
    let checks = of(FindingLevel::Pass) + fails;
    let mut out: Vec<String> = findings
        .iter()
        .filter(|f| f.level != FindingLevel::Unknown)
        .map(|f| {
            format!(
                "{:<4} {}: {}",
                f.level.as_str().to_uppercase(),
                f.what,
                f.message
            )
        })
        .collect();
    if !unknowns.is_empty() {
        out.push(String::new());
        out.push("UNKNOWN".to_string());
        out.extend(
            unknowns
                .iter()
                .map(|f| format!("UNKNOWN {}: {}", f.what, f.message)),
        );
    }
    out.push(String::new());
    out.push(if fails > 0 || !unknowns.is_empty() {
        let unknown = if unknowns.is_empty() {
            String::new()
        } else {
            format!(", {} unknown", unknowns.len())
        };
        format!("FAIL: {fails} failing, {warns} warnings{unknown}")
    } else {
        format!("PASS: {checks} checks, {warns} warnings")
    });
    out.join("\n")
}

/// The verified and per-language syntactic arrow counts that `check --strict` prints.
pub fn format_strict_arrow_summary(counts: &StrictArrowCounts) -> String {
    let mut out = vec![format!("Arrows: {} verified", counts.verified)];
    for &language in SyntacticLanguage::ALL {
        let count = counts.syntactic.get(&language).copied().unwrap_or(0);
        out.push(format!("{count} syntactic ({})", language.label()));
    }
    out.join("\n")
}

pub(super) fn format_also_changed_line(file: &UncoveredFile, limit: Option<&str>) -> String {
    let limit = limit.map_or_else(String::new, |l| format!(" — line limit: {l}"));
    let caption = file
        .caption
        .as_ref()
        .map_or_else(String::new, |c| format!("  authored: {c}"));
    format!("  {} {}{limit}{caption}", file.file, file.stat)
}

pub(super) fn also_line_limit(model: &ReportModel, file: &UncoveredFile) -> Option<String> {
    let changed = model
        .changed_files
        .iter()
        .find(|c| c.file == file.file || c.previous_path.as_deref() == Some(file.file.as_str()));
    line_limit(changed)
}

pub(super) fn format_also_changed_header(count: usize) -> String {
    let files = if count == 1 { "file" } else { "files" };
    format!("also changed ({count} changed {files} without an anchored element):")
}

pub(super) fn format_feedback_item(item: &FeedbackItem) -> String {
    let types = item.type_check.as_ref().map(|c| {
        format!(
            "type {}: {}",
            tag(c.proof),
            inline(beside_label(c.proof, &c.detail))
        )
    });
    let flow = item.flow_check.as_ref().map(|c| {
        format!(
            "flow {}: {}",
            tag(c.proof),
            inline(beside_label(c.proof, &c.detail))
        )
    });
    let checks: Vec<String> = types.into_iter().chain(flow).collect();
    let checks = if checks.is_empty() {
        String::new()
    } else {
        format!(" ({})", checks.join("; "))
    };
    format!(
        "      feedback {}: {}{checks}",
        tag(item.proof),
        inline(&item.label)
    )
}

pub(super) fn format_element_header(e: &ReportElement, single: bool) -> String {
    let place = match e.kind {
        ElementKind::Box => format!("in {}", or_undefined(&e.lane)),
        ElementKind::Arrow => format!(
            "{} -> {} {}",
            or_undefined(&e.from),
            or_undefined(&e.to),
            e.arrow_kind.map_or("undefined", ArrowKind::as_str)
        ),
    };
    let marker = if single {
        String::new()
    } else {
        format!(" [{}]", e.marker.map_or("unmarked", |m| m.as_str()))
    };
    let mut flags = String::new();
    if e.kind == ElementKind::Arrow {
        if e.backward == Some(true) {
            flags.push_str(" [backward]");
        }
        if let Some(group) = truthy(&e.group) {
            flags.push_str(&format!(" [group={group}]"));
        }
    }
    format!(
        "  {} {} {place}{marker} \"{}\"{flags}",
        e.kind.as_str(),
        e.id,
        e.title
    )
}

pub(super) fn format_type_header(t: &ReportTypeModel) -> String {
    format!(
        "  type {} \"{}\" ({}) {} ({}): {}",
        t.id,
        js_string(Some(&t.label)),
        js_string(Some(&t.kind)),
        tag(t.proof),
        t.proof_detail,
        js_string(Some(&t.definition))
    )
}

pub(super) fn lane_status(lane: &ReportLane) -> String {
    match truthy(&lane.context) {
        Some(context) => format!("context {context}"),
        None => "authored (anchored, not analysed: no execution context)".to_string(),
    }
}

pub(super) fn format_lane(lane: &ReportLane, code: &[String]) -> String {
    let caption = truthy(&lane.caption).map_or_else(String::new, |c| format!(" — {c}"));
    format!(
        "lane {} \"{}\" {}{caption}{}",
        lane.id,
        lane.label,
        lane_status(lane),
        at_code(code)
    )
}

/// `t.term` and `t.text` of an authored term.
pub(super) fn term_fields(term: &Raw) -> Result<(Option<&Raw>, Option<&Raw>), ReportFileError> {
    match term {
        Raw::Null => Err(ReportFileError(
            "Cannot read properties of null (reading 'term')".to_string(),
        )),
        Raw::Map(map) => Ok((map.get("term"), map.get("text"))),
        _ => Ok((None, None)),
    }
}

pub(super) fn short_revision(model: &ReportModel) -> String {
    let short = |revision: &str| utf16_slice(revision, 0, Some(9));
    match truthy(&model.revision) {
        Some(revision) => format!("revision {}", short(revision)),
        None => format!(
            "{}..{}",
            short(&model.base_revision),
            short(&model.head_revision)
        ),
    }
}

pub(super) fn footer_meta(model: &ReportModel) -> FooterMeta<'_> {
    FooterMeta {
        base_revision: &model.base_revision,
        head_revision: &model.head_revision,
        revision: model.revision.as_deref(),
        preview_faults: model.preview_faults,
    }
}

pub(super) fn panels_by_id(model: &ReportModel) -> Panels<'_> {
    model.panels.iter().map(|p| (p.id.as_str(), p)).collect()
}

/// A bundle's two ends as the templates print them: an absent one reads `undefined`.
pub(super) fn bundle_ends(bundle: &PortBundleSummary) -> (&str, &str) {
    (
        bundle.from.as_deref().unwrap_or("undefined"),
        bundle.to.as_deref().unwrap_or("undefined"),
    )
}

pub(super) fn boxes_by_id(elements: &[ReportElement]) -> Boxes<'_> {
    elements
        .iter()
        .filter(|e| e.kind == ElementKind::Box)
        .map(|e| (e.id.as_str(), e))
        .collect()
}

/// `from → to`, an unknown lane printed as TypeScript's template literal prints it.
pub(super) fn movement(moved: &Movement) -> String {
    format!(
        "{} → {}",
        or_undefined(&moved.from),
        or_undefined(&moved.to)
    )
}
