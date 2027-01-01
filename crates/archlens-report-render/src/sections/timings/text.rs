use crate::text_ledger::{Panels, Verifier, Writer, prefixed};
use archlens_core::js::number_to_string;
use archlens_report_model::js_raw::truthy;
use archlens_report_model::sections::Timings as Model;
use archlens_report_model::sections::format_duration;

pub(in crate::sections) fn text(timings: &Model, w: &mut Writer, _: &Panels<'_>) {
    let unit = timings.unit;
    w.raw("");
    w.emit(
        "timings",
        format!(
            "timings \"{}\" [{}] axis \"{}\" 0..{}",
            timings.title,
            unit.as_str(),
            timings.axis_label,
            format_duration(timings.axis_max_us, unit)
        ),
    );
    if let Some(caption) = &timings.caption {
        w.emit("timings", format!("  authored: {caption}"));
    }
    let number = |value: Option<f64>| {
        value.map_or_else(
            || "none".to_string(),
            |v| format!("{} (!)", number_to_string(v)),
        )
    };
    for side in [&timings.base, &timings.head] {
        let detail = truthy(&side.revision_detail).map_or_else(String::new, |d| format!(" ({d})"));
        let revision = format!("{}{detail}", side.revision_status.as_str());
        let source = format!(
            "source={} run={} revision={revision}",
            side.source_path.as_deref().unwrap_or("none"),
            side.run.as_deref().unwrap_or("none")
        );
        let missing = truthy(&side.missing_reason).map_or_else(String::new, |r| format!(" ({r})"));
        w.emit(
            "timings",
            format!(
                "  {} \"{}\" {source} resolutionUs={}{missing}",
                side.side.as_str(),
                side.label,
                number(side.resolution_us)
            ),
        );
        let at = |file: &Option<String>, line: Option<f64>| {
            truthy(file).map_or_else(String::new, |file| {
                let line = line
                    .filter(|l| *l != 0.0 && !l.is_nan())
                    .map_or_else(String::new, |l| format!(":{}", number_to_string(l)));
                format!(" at {file}{line}@{}", side.side.as_str())
            })
        };
        for track in &side.tracks {
            let lane = truthy(&track.lane).map_or_else(String::new, |l| format!(" lane={l}"));
            if track.missing {
                w.emit(
                    "timings",
                    format!(
                        "    track {} \"{}\" [not-measured] {source} resolutionUs={} ({}){lane}",
                        track.id,
                        track.label,
                        number(side.resolution_us),
                        side.missing_reason
                            .as_deref()
                            .unwrap_or("no spans recorded")
                    ),
                );
                continue;
            }
            for bar in &track.bars {
                w.emit(
                    "timings",
                    format!(
                        "    span {} \"{}\" [{}] start={} dur={} {source} resolutionUs={}{}",
                        track.id,
                        bar.name,
                        if bar.unmeasured {
                            "unmeasured"
                        } else {
                            "measured"
                        },
                        format_duration(bar.start_us, unit),
                        format_duration(bar.dur_us, unit),
                        number(bar.resolution_us),
                        at(&bar.file, bar.line)
                    ),
                );
            }
            for instant in &track.instants {
                w.emit(
                    "timings",
                    format!(
                        "    instant {} \"{}\" at={} {source} resolutionUs={}{}",
                        track.id,
                        instant.name,
                        format_duration(instant.at_us, unit),
                        number(instant.resolution_us),
                        at(&instant.file, instant.line)
                    ),
                );
            }
        }
    }
}

pub(in crate::sections) fn ledger(timings: &Model, check: &mut Verifier<'_>, _: &Panels<'_>) {
    check.lines(
        "timings",
        "timings",
        &[
            format!("timings \"{}\"", timings.title),
            prefixed("authored: ", &timings.caption),
            timings.base.missing_reason.clone().unwrap_or_default(),
            timings.head.missing_reason.clone().unwrap_or_default(),
        ],
    );
}
