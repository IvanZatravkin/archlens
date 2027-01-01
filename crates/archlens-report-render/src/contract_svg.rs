//! Port of `src/report/contract-svg.ts`.

use archlens_core::js::{math_round, number_to_string as num};
use archlens_drawing::escape_xml as esc;

use archlens_report_model::doc::Raw;
pub use archlens_report_model::geometry::{Point as SvgPoint, Rect as SvgRect};
use archlens_report_model::js_raw::{js_string, js_string_or_empty, strict_eq};
use archlens_report_model::records::{
    ArrowKind, PortBundleSummary, PortModel, PortWiring, ProofLevel, proof_display,
};

// @topic svg-diagram-drawing
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PortTextClass {
    PortName,
    PortType,
    PortTag,
    Badge,
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug)]
pub struct PortRowText {
    pub text: String,
    pub cls: PortTextClass,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub panel_id: Option<String>,
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug)]
pub struct SourceTag {
    pub rect: SvgRect,
    pub text: String,
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug)]
pub struct PortPill {
    pub rect: SvgRect,
    pub text: String,
    pub cls: String,
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug)]
pub struct PortRowGeometry {
    pub port: PortModel,
    pub box_id: String,
    pub row_rect: SvgRect,
    pub pin: SvgPoint,
    pub two_line: Option<bool>,
    pub source_tag_rects: Option<Vec<SourceTag>>,
    pub name_text: PortRowText,
    pub type_text: Option<PortRowText>,
    pub to_tag_text: Option<PortRowText>,
    /// Only on a port whose claim is not checked, authored or at fault.
    pub proof_pill: Option<PortPill>,
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug)]
pub struct BundleTextLine {
    pub text: String,
    pub cls: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub proof_for: Option<String>,
}

// @topic svg-diagram-drawing
#[derive(Clone, Debug)]
pub struct BundleBracketGeometry {
    pub summary: PortBundleSummary,
    pub picture_id: String,
    pub arrow_kind: ArrowKind,
    pub bracket_paths: Vec<String>,
    pub points: Vec<SvgPoint>,
    pub lines: Vec<BundleTextLine>,
}

// @topic xml-escaping
/// Escapes any authored value; an absent one is empty.
pub fn esc_svg(value: Option<&Raw>) -> String {
    esc(&js_string_or_empty(value))
}

// @topic svg-diagram-drawing
pub fn proof_wire_classes(proof: ProofLevel) -> Vec<String> {
    vec![proof_display(proof).pill_class.to_string()]
}

// @topic svg-diagram-drawing
/// Renders a rounded pill badge SVG pair (`pill-r` + `pill-t`) with optional semantic classes.
pub fn render_badge_pill_svg(rect: SvgRect, text: &str, cls: Option<&str>) -> String {
    let rx = (rect.h / 2.0).floor().min(8.0);
    let cls_part = match cls {
        Some(cls) if !cls.is_empty() => format!(" {}", esc(cls)),
        _ => String::new(),
    };
    let ty = rect.y + math_round(rect.h * 0.72);
    format!(
        r#"<rect class="pill-r{cls_part}" x="{}" y="{}" width="{}" height="{}" rx="{}"/><text class="t-badge pill-t{cls_part}" x="{}" y="{}" text-anchor="middle">{}</text>"#,
        num(rect.x),
        num(rect.y),
        num(rect.w),
        num(rect.h),
        num(rx),
        num(rect.x + rect.w / 2.0),
        num(ty),
        esc(text),
    )
}

// @topic svg-diagram-drawing
/// Renders one module contract port row inside a box, including pin, tags, name, type/typeRef link,
/// and proof pill.
pub fn render_port_row_svg(port: &PortRowGeometry) -> String {
    let p = &port.port;
    let proof = proof_display(p.proof);
    let proof_cls = proof.pill_class;
    let direction = p.direction.as_str();
    let type_part = port.type_text.as_ref().map_or_else(String::new, |t| {
        let (x, y, text) = (num(t.x), num(t.y), esc(&t.text));
        match t.panel_id.as_deref().filter(|id| !id.is_empty()) {
            Some(id) => format!(
                r#"<g class="port-type-link" data-open="{}" tabindex="0" role="button" aria-label="{}"><text class="t-port-type port-typeref" x="{x}" y="{y}">{text}</text></g>"#,
                esc(id),
                esc(&format!("type {}", t.text)),
            ),
            None => format!(r#"<text class="t-port-type" x="{x}" y="{y}">{text}</text>"#),
        }
    });
    let source_tag_part: String = port
        .source_tag_rects
        .iter()
        .flatten()
        .map(|tag| render_badge_pill_svg(tag.rect, &tag.text, Some("port-tag")))
        .collect();
    let to_tag_part = port.to_tag_text.as_ref().map_or_else(String::new, |t| {
        format!(
            r#"<text class="t-port-tag" x="{}" y="{}">{}</text>"#,
            num(t.x),
            num(t.y),
            esc(&t.text)
        )
    });
    let proof_part = port.proof_pill.as_ref().map_or_else(String::new, |pill| {
        render_badge_pill_svg(pill.rect, &pill.text, Some(&pill.cls))
    });
    // `p.displayType ?? p.typeRef`, shown only when truthy.
    let full_type = p
        .display_type
        .as_ref()
        .filter(|value| **value != Raw::Null)
        .or(p.type_ref.as_ref())
        .filter(|value| value.truthy())
        .map(|value| js_string(Some(value)));
    let full_type = full_type.as_deref();
    let aria = [direction, &p.name, full_type.unwrap_or(""), proof.label]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let mut titles = vec![format!(
        "{direction} {}{}",
        p.name,
        full_type.map_or_else(String::new, |t| format!(": {t}"))
    )];
    if let (Some(authored), Some(derived)) = (&p.authored_type, &p.derived_type)
        && authored.truthy()
        && derived.truthy()
        && !strict_eq(Some(authored), Some(derived))
    {
        titles.push(format!("authored: {}", js_string(Some(authored))));
    }
    titles.push(format!("[{}]", proof.label));
    let wiring_cls = match p.wiring {
        Some(PortWiring::Unwired) => " port-row-unwired",
        Some(PortWiring::Boundary) => " port-row-boundary",
        _ => "",
    };
    let two_line = if port.two_line == Some(true) {
        " port-row-2l"
    } else {
        ""
    };
    format!(
        r#"<g class="port-row{two_line}{wiring_cls} {proof_cls}" data-open="{}" tabindex="0" role="button" aria-label="{}"><title>{}</title><rect class="port-row-bg" x="{}" y="{}" width="{}" height="{}" rx="3"/><circle class="port-pin {direction} {proof_cls}" cx="{}" cy="{}" r="3.5"/>{source_tag_part}<text class="t-port-name" x="{}" y="{}">{}</text>{type_part}{to_tag_part}{proof_part}</g>"#,
        esc(&p.panel_id),
        esc(&aria),
        esc(&titles.join(" — ")),
        num(port.row_rect.x),
        num(port.row_rect.y),
        num(port.row_rect.w),
        num(port.row_rect.h),
        num(port.pin.x),
        num(port.pin.y),
        num(port.name_text.x),
        num(port.name_text.y),
        esc(&port.name_text.text),
    )
}

// @topic svg-diagram-drawing
/// Renders a bundled wire group with bracket rail paths, `stroke-width: 3.5` bundled wire, and
/// `N ports: ...` label.
pub fn render_bundle_bracket_svg(bundle: &BundleBracketGeometry) -> String {
    let s = &bundle.summary;
    let proof = proof_display(s.proof);
    let proof_cls = proof.pill_class;
    let kind = bundle.arrow_kind.as_str();
    let d = format!(
        "M{}",
        bundle
            .points
            .iter()
            .map(|pt| format!("{},{}", num(pt.x), num(pt.y)))
            .collect::<Vec<_>>()
            .join("L")
    );
    let tip_suffix = match s.proof {
        ProofLevel::Fault => "-fault",
        ProofLevel::NotChecked => "-unchecked",
        _ => "",
    };
    let rails: String = bundle
        .bracket_paths
        .iter()
        .map(|bp| format!(r#"<path class="bundle-rail" d="{bp}"/>"#))
        .collect();
    let labels: String = bundle
        .lines
        .iter()
        .map(|t| {
            let proof_for = match t.proof_for.as_deref().filter(|id| !id.is_empty()) {
                Some(id) => format!(r#" data-proof-for="{}""#, esc(id)),
                None => String::new(),
            };
            format!(
                r#"<text class="t-{}" x="{}" y="{}"{proof_for}>{}</text>"#,
                esc(&t.cls),
                num(t.x),
                num(t.y),
                esc(&t.text)
            )
        })
        .collect();
    format!(
        r#"<g class="wire bundle {kind} {proof_cls}" data-open="{}" tabindex="0" role="button" aria-label="{}" data-wire-id="{}">{rails}<path class="bundle-wire w" d="{d}" stroke-width="3.5" marker-end="url(#{}-tip-{kind}{tip_suffix})"/><path class="hit" d="{d}"/>{labels}</g>"#,
        esc(&s.panel_id),
        esc(&format!("{} ({})", s.label, proof.label)),
        esc(&s.id),
        esc(&bundle.picture_id),
    )
}

// @topic visual-color-tokens
/// Shared CSS rules for contract ports, bundles, navigation links, and proof grammar using `--al-*`
/// tokens only.
pub fn contract_css_rules() -> String {
    [
        r".pic-nav{margin:0 0 8px;font-size:13px}",
        r".pic-nav a,.zoom-link{color:var(--al-modified);text-decoration:none;font-size:12px}",
        r".pic-nav a:hover,.zoom-link:hover{text-decoration:underline}",
        r".pic .zoom-link-t{fill:var(--al-modified);font-size:12px;font-weight:600;cursor:pointer}",
        r".pic .port-row{cursor:pointer}",
        r".pic .port-row-bg{fill:transparent;stroke:none}",
        r".pic .port-row:hover .port-row-bg,.pic .port-row.sel .port-row-bg,.pic .port-row:focus-visible .port-row-bg{fill:var(--al-surface)}",
        r".pic .port-row:focus-visible .port-row-bg{stroke:var(--al-focus);stroke-width:1.5}",
        r".pic .port-pin{fill:var(--al-canvas);stroke:var(--al-line);stroke-width:1.8}",
        r".pic .port-pin.proof-verified{fill:var(--al-added);stroke:var(--al-added)}",
        r".pic .port-pin.proof-syntactic,.pic .port-pin.proof-authored{fill:var(--al-canvas);stroke:var(--al-line)}",
        r".pic .port-pin.proof-unchecked{fill:var(--al-surface);stroke:var(--al-caution)}",
        r".pic .port-pin.proof-fault{fill:var(--al-fault);stroke:var(--al-fault)}",
        // Rows with no wire keep the pin hollow and never take a fault colour of their own; a fault still shows red.
        r".pic .port-row-unwired:not(.proof-fault) .port-pin{fill:var(--al-canvas);stroke:var(--al-untouched)}",
        r".pic .port-row-unwired .t-port-name,.pic .port-row-unwired .t-port-type{fill:var(--al-ink-muted)}",
        r".pic .port-row-boundary:not(.proof-fault) .port-pin{fill:var(--al-canvas)}",
        r".pic .t-port-name{font-size:12px;font-weight:600;fill:var(--al-ink)}",
        r".pic .t-port-type{font-size:11px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;fill:var(--al-ink-muted)}",
        r".pic .t-port-type.port-typeref{fill:var(--al-modified);text-decoration:underline;cursor:pointer}",
        r".pic .t-port-tag{font-size:11px;font-weight:600;fill:var(--al-ink-muted)}",
        r".pic .pill-r.port-tag{fill:var(--al-surface);stroke:var(--al-line);stroke-width:1}",
        r".pic .pill-t.port-tag{fill:var(--al-ink-muted);font-weight:600}",
        r".pic .bundle-rail{fill:none;stroke:var(--al-line);stroke-width:1.6}",
        r".pic .bundle-wire{fill:none;stroke-width:3.5}",
        r".pic .bundle:focus-visible .bundle-wire,.pic .bundle.sel .bundle-wire{stroke:var(--al-focus);stroke-width:4.5}",
        r".pic .proof-verified .w{stroke-dasharray:none}",
        r".pic .proof-syntactic .w,.pic .bundle.proof-syntactic .bundle-wire,.frame-pic .fedge.frame-call-shape .w{stroke-dasharray:var(--al-dash-inferred)}",
        r".pic .proof-authored .w,.pic .bundle.proof-authored .bundle-wire,.frame-pic .fedge.proof-authored .w{stroke-dasharray:var(--al-dash-authored)}",
        r".pic .proof-unchecked .w,.pic .bundle.proof-unchecked .bundle-wire,.frame-pic .fedge.proof-unchecked .w{stroke:var(--al-caution);stroke-dasharray:var(--al-dash-authored)}",
        r".pic marker.proof-unchecked .tip,.frame-pic marker.proof-unchecked .tip{fill:var(--al-caution);stroke:var(--al-caution)}",
        r".pic .proof-fault .w,.pic .bundle.proof-fault .bundle-wire,.frame-pic .fedge.proof-fault .w{stroke:var(--al-fault);stroke-width:2.8}",
        r".pic .bundle.proof-fault .bundle-wire{stroke-width:3.5}",
        r".pic marker.proof-fault .tip,.frame-pic marker.proof-fault .tip{fill:var(--al-fault);stroke:var(--al-fault)}",
        r".pic .t-badge.proof-fault,.pic .bundle.proof-fault .t-label{fill:var(--al-fault);font-weight:600}",
        r".pic .t-badge.proof-unchecked,.pic .bundle.proof-unchecked .t-label{fill:var(--al-caution);font-weight:600}",
        r".pic .t-badge.proof-syntactic,.pic .t-badge.proof-authored{fill:var(--al-ink-muted)}",
        r".pic .pill-r.proof-verified{fill:var(--al-surface);stroke:var(--al-added);stroke-width:1}",
        r".pic .pill-t.proof-verified{fill:var(--al-added)}",
        r".pic .pill-r.proof-syntactic{fill:var(--al-surface);stroke:var(--al-line);stroke-dasharray:var(--al-dash-inferred);stroke-width:1}",
        r".pic .pill-t.proof-syntactic{fill:var(--al-ink-muted)}",
        r".pic .pill-r.proof-authored{fill:var(--al-surface);stroke:var(--al-line);stroke-dasharray:var(--al-dash-authored);stroke-width:1}",
        r".pic .pill-t.proof-authored{fill:var(--al-ink-muted)}",
        r".pic .pill-r.proof-unchecked{fill:var(--al-surface);stroke:var(--al-caution);stroke-width:1}",
        r".pic .pill-t.proof-unchecked{fill:var(--al-caution)}",
        r".pic .pill-r.proof-fault{fill:var(--al-fault);stroke:var(--al-fault)}",
        r".pic .pill-t.proof-fault{fill:var(--al-on-badge)}",
        r".pill.proof-verified{background:var(--al-added)}",
        r".pill.proof-syntactic{background:var(--al-surface);color:var(--al-ink);border:1px dashed var(--al-line)}",
        r".pill.proof-authored{background:var(--al-surface);color:var(--al-ink);border:1px dotted var(--al-line)}",
        r".pill.proof-unchecked{background:var(--al-surface);color:var(--al-caution);border:1px solid var(--al-caution)}",
        r".pill.proof-fault{background:var(--al-fault)}",
        r".frame-pic .pill-r{fill:var(--al-surface);stroke:var(--al-line);stroke-width:1}",
        r".frame-pic .pill-t{font-size:11px;font-weight:700;fill:var(--al-ink)}",
        r".frame-pic .pill-r.frame-measured{stroke:var(--al-cat-2)}",
        r".frame-pic .pill-r.proof-fault{fill:var(--al-fault);stroke:var(--al-fault)}",
        r".frame-pic .pill-t.proof-fault{fill:var(--al-on-badge)}",
        r".frame-pic .fstep.proof-fault .frame,.frame-pic .fres.proof-fault .frame{stroke:var(--al-fault);stroke-width:2.5}",
        r".frame-pic .fedge.proof-fault .flabel{fill:var(--al-fault);font-weight:600}",
    ]
    .join("\n")
}
