use crate::text_ledger::{Panels, Verifier, Writer, prefixed};
use archlens_report_model::js_raw::truthy;
use archlens_report_model::sections::Crates as Model;

pub(in crate::sections) fn text(crates: &Model, w: &mut Writer, _: &Panels<'_>) {
    w.raw("");
    w.emit("crates", format!("crates \"{}\"", crates.title));
    if let Some(caption) = &crates.caption {
        w.emit("crates", format!("  authored: {caption}"));
    }
    for line in &crates.agent_text {
        w.emit("crates", line.clone());
    }
    for p in &crates.paths {
        w.emit(
            "crates",
            format!(
                "  path ({}): {} — {}",
                p.side.as_str(),
                p.hops.join(", "),
                p.caption
            ),
        );
    }
    for ev in &crates.evidence {
        let target = truthy(&ev.target).map_or_else(String::new, |t| format!(" ({t})"));
        w.emit(
            "crates",
            format!(
                "  evidence ({}): {} -> {}{target} at {}:{} ({})",
                ev.side.as_str(),
                ev.from,
                ev.to,
                ev.file,
                ev.line,
                ev.text
            ),
        );
    }
    if !crates.undrawn_between.is_empty() {
        w.emit(
            "crates",
            format!(
                "  undrawn between drawn crates: {}",
                crates.undrawn_between.join(", ")
            ),
        );
    }
    if crates.undrawn_total > 0 {
        w.emit(
            "crates",
            format!(
                "  undrawn parsed edges: {} (checked unchanged)",
                crates.undrawn_total
            ),
        );
    }
    for group in &crates.aside {
        w.emit(
            "crates",
            format!(
                "  aside group \"{}\": {}",
                group.label,
                group.members.join(", ")
            ),
        );
    }
}

pub(in crate::sections) fn ledger(crates: &Model, check: &mut Verifier<'_>, _: &Panels<'_>) {
    let mut needles = vec![
        format!("crates \"{}\"", crates.title),
        prefixed("authored: ", &crates.caption),
    ];
    needles.extend(crates.paths.iter().map(|p| p.caption.clone()));
    needles.extend(
        crates
            .evidence
            .iter()
            .map(|e| format!("{} -> {}", e.from, e.to)),
    );
    check.lines("crates", "crates", &needles);
}
