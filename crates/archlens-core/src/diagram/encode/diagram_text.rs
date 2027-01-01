use indexmap::{IndexMap, IndexSet};

use super::super::model::{
    ArrowCheck, DiagramsData, LinkCount, OmittedLink, ResolvedBox, ResolvedDiagram,
};
use super::DiagramEncoder;
use crate::js::utf16_slice;

fn short(digest: &str) -> String {
    utf16_slice(
        digest.strip_prefix("sha256:").unwrap_or(digest),
        0,
        Some(12),
    )
}

fn revision(data: &DiagramsData) -> String {
    data.revision
        .as_deref()
        .filter(|text| !text.is_empty())
        .map_or_else(|| data.label.clone(), short)
}

fn kinds(k: &[String]) -> String {
    k.join("/")
}

fn line(label: &str, items: &[String]) -> Option<String> {
    (!items.is_empty()).then(|| format!("- **{label}**: {}", items.join(", ")))
}

fn header(data: &DiagramsData, d: &ResolvedDiagram, slice: &str) -> String {
    format!(
        "<!-- archlens:diagram id=\"{}\" slice=\"{slice}\" rev=\"{}\" links=\"sha256:{}\" encoder=\"{}\" -->",
        d.id,
        revision(data),
        short(&d.links.hash),
        COMPACT_TEXT.version(),
    )
}

fn arrow(a: &ArrowCheck) -> String {
    let mut name = format!(
        "{}->{} {}{}",
        a.from,
        a.to,
        a.kind,
        if a.stated { "" } else { "?" }
    );
    if let Some(purpose) = a.purpose.as_deref().filter(|text| !text.is_empty()) {
        name += &format!(" \"{purpose}\"");
    }
    let reason = a.reason.as_deref();
    match a.status.as_str() {
        "backed" => {
            let direction = if a.code_direction.as_deref() == Some("reverse") {
                format!(" ({} extends {})", a.to, a.from)
            } else {
                String::new()
            };
            let via = match a.count.via_copies {
                0 => String::new(),
                n => format!(" {n} via worker copy"),
            };
            format!("{name}[{}{via}]{direction}", a.count.edges)
        }
        "not-checkable" => format!("{name} ({})", reason.unwrap_or("undefined")),
        _ => {
            let opposite = a
                .opposite
                .as_ref()
                .filter(|o| o.edges != 0)
                .map_or_else(String::new, |o| {
                    format!("; {} opposite: {}", o.edges, kinds(&o.kinds))
                });
            let reason = reason
                .filter(|text| !text.is_empty())
                .map_or_else(String::new, |r| format!("; {r}"));
            format!("{name} (0{opposite}{reason})")
        }
    }
}

fn link(o: &OmittedLink) -> String {
    let via = match o.count.via_copies {
        0 => String::new(),
        n => format!(", {n} via worker copy"),
    };
    format!(
        "{}->{}[{} {}{via}]",
        o.from,
        o.to,
        o.count.edges,
        kinds(&o.count.kinds)
    )
}

fn sites(l: &LinkCount) -> String {
    if l.samples.is_empty() {
        return String::new();
    }
    let samples: Vec<String> = l
        .samples
        .iter()
        .map(|s| format!("{}:{}", s.file, s.line))
        .collect();
    format!(": {}", samples.join(" "))
}

/// Collapses a folder with at least three uncovered files under the scope's literal prefix into one
/// entry.
fn grouped(files: &[String], patterns: &[String]) -> Vec<String> {
    let literal = patterns
        .first()
        .and_then(|p| p.split(['*', '?', '[', '{']).next())
        .unwrap_or("");
    let root = &literal[..literal.rfind('/').map_or(0, |i| i + 1)];
    let rest_of = |f: &'_ String| f.strip_prefix(root).unwrap_or(f).to_string();
    let rests: Vec<String> = files.iter().map(rest_of).collect();
    let mut folders: IndexMap<&str, usize> = IndexMap::new();
    for rest in &rests {
        if let Some((folder, _)) = rest.split_once('/') {
            *folders.entry(folder).or_default() += 1;
        }
    }
    let entries: IndexSet<String> = rests
        .iter()
        .map(|rest| match rest.split_once('/') {
            Some((folder, _)) if folders[folder] >= 3 => {
                format!("{folder}/**({}f)", folders[folder])
            }
            _ => rest.clone(),
        })
        .collect();
    entries.into_iter().collect()
}

fn box_summary(b: &ResolvedBox) -> String {
    match b.kind.as_str() {
        "package" => format!("{}=[pkg:{}]", b.id, b.packages.join("|")),
        "concept" => format!("{}=[concept]", b.id),
        "unlinked" => format!("{}=[no links]", b.id),
        _ => {
            let tests = match b.tests {
                0 => String::new(),
                n => format!(" +{n}t"),
            };
            format!("{}({}f{tests})", b.id, b.files.len())
        }
    }
}

fn premises(data: &DiagramsData) -> Option<String> {
    let mut items: Vec<String> = data
        .premises
        .worker_copies
        .iter()
        .map(|p| {
            format!(
                "worker copies {} -> {} ({} mapped, {} unmapped)",
                p.premise.directory,
                p.premise.source_root,
                p.mapped,
                p.unmapped.len()
            )
        })
        .collect();
    let folds = &data.premises.helper_folds;
    if !folds.packages.is_empty() || !folds.files.is_empty() {
        let all: Vec<&str> = folds
            .packages
            .iter()
            .chain(&folds.files)
            .map(String::as_str)
            .collect();
        items.push(format!("helper folds {}", all.join(" ")));
    }
    line("Premises (trusted configuration)", &items)
}

// @topic mermaid-diagram-checking
/// TypeScript's `compactText`.
pub struct CompactText;

pub const COMPACT_TEXT: CompactText = CompactText;

impl DiagramEncoder for CompactText {
    fn version(&self) -> &'static str {
        "compact-text/1"
    }

    fn overview(&self, data: &DiagramsData, d: &ResolvedDiagram) -> String {
        let by = |status: &str| -> Vec<String> {
            d.arrows
                .iter()
                .filter(|a| a.status == status)
                .map(arrow)
                .collect()
        };
        let backed = by("backed");
        let visible: Vec<String> = d.omitted.iter().filter(|o| !o.folded).map(link).collect();
        let folded = d.omitted.len() - visible.len();
        let place = d.doc.as_ref().map_or_else(
            || "no diagram read".to_string(),
            |doc| format!("{}:{}", doc.path, doc.line),
        );
        let gaps: Vec<String> = d
            .boxes
            .iter()
            .filter(|b| b.unresolved_calls != 0)
            .map(|b| format!("{} {}", b.id, b.unresolved_calls))
            .collect();
        let boxes: Vec<String> = d.boxes.iter().map(box_summary).collect();
        let unstated = d
            .arrows
            .iter()
            .any(|a| !a.stated)
            .then(|| "- kind? = not stated in the links file; checked as uses".to_string());
        let omitted = (!d.omitted.is_empty()).then(|| {
            let folded = match folded {
                0 => String::new(),
                n => format!("; {n} type-only child-to-parent folded"),
            };
            let list = if visible.is_empty() {
                String::new()
            } else {
                format!(": {}", visible.join(", "))
            };
            format!(
                "- **Omitted links ({} pairs{folded})**{list}",
                d.omitted.len()
            )
        });
        let overlaps: Vec<String> = d
            .overlaps
            .iter()
            .map(|o| format!("{}{{{}}}", o.file, o.boxes.join("|")))
            .collect();
        let helpers: Vec<String> = d
            .helpers
            .iter()
            .map(|h| format!("{}[{}]", h.target, h.edges))
            .collect();
        let not_read: Vec<String> = d
            .not_read
            .iter()
            .map(|n| format!("L{} `{}`", n.line, n.text))
            .collect();

        let lines = [
            Some(header(data, d, "overview")),
            Some(format!(
                "## Diagram {} ({place} @ {})",
                d.id,
                revision(data)
            )),
            line(&format!("Boxes ({})", d.boxes.len()), &boxes),
            line(
                &format!("Backed ({}/{})", backed.len(), d.arrows.len()),
                &backed,
            ),
            line("No captured edge", &by("no-edge")),
            line("Not checkable", &by("not-checkable")),
            unstated,
            omitted,
            line(
                &format!(
                    "Uncovered in {} ({}/{} prod files)",
                    d.scope.patterns.join(" "),
                    d.scope.uncovered.len(),
                    d.scope.files
                ),
                &grouped(&d.scope.uncovered, &d.scope.patterns),
            ),
            line("Matched by several boxes (unassigned)", &overlaps),
            line("Gaps: unresolved calls", &gaps),
            line("Folded helpers", &helpers),
            premises(data),
            line("Mermaid not read", &not_read),
            line("Links problems", &d.problems),
        ];
        lines.into_iter().flatten().collect::<Vec<_>>().join("\n")
    }

    fn r#box(&self, data: &DiagramsData, d: &ResolvedDiagram, b: &ResolvedBox) -> String {
        let arrows = |keep: &dyn Fn(&ArrowCheck) -> bool| -> Vec<String> {
            d.arrows
                .iter()
                .filter(|a| keep(a))
                .map(|a| arrow(a) + &sites(&a.count))
                .collect()
        };
        let omitted = |keep: &dyn Fn(&OmittedLink) -> bool| -> Vec<String> {
            d.omitted
                .iter()
                .filter(|o| keep(o))
                .map(|o| {
                    let folded = if o.folded { " folded" } else { "" };
                    link(o) + folded + &sites(&o.count)
                })
                .collect()
        };
        let covers = if b.kind == "package" {
            format!("package {}", b.packages.join(", "))
        } else {
            let claimed: Vec<String> = b
                .patterns
                .iter()
                .cloned()
                .chain(b.packages.iter().map(|p| format!("pkg:{p}")))
                .collect();
            let claimed = claimed.join(", ");
            let tests = match b.tests {
                0 => String::new(),
                n => format!(" (+{n} tests)"),
            };
            let generated = match b.generated {
                0 => String::new(),
                n => format!(" (+{n} generated)"),
            };
            format!(
                "{} -> {} prod files{tests}{generated}",
                if claimed.is_empty() {
                    &b.kind
                } else {
                    &claimed
                },
                b.files.len()
            )
        };
        let declarations: Vec<String> = b
            .symbols
            .iter()
            .map(|s| match &s.site {
                Some(site) => {
                    let status = if s.status == "found" {
                        String::new()
                    } else {
                        format!(" {}", s.status)
                    };
                    format!("{}@{}:{}{status}", s.name, site.file, site.line)
                }
                None => format!("{} {}", s.name, s.status),
            })
            .collect();
        let top: Vec<String> = b
            .top
            .iter()
            .map(|t| format!("{}[{}]", t.name, t.incoming))
            .collect();

        let lines = [
            Some(header(data, d, &format!("box:{}", b.id))),
            Some(format!(
                "## Box {} \"{}\" ({} @ {})",
                b.id,
                b.label,
                d.id,
                revision(data)
            )),
            Some(format!("- **Covers**: {covers}")),
            b.note
                .as_deref()
                .filter(|note| !note.is_empty())
                .map(|note| format!("- **Note**: {note}")),
            line("Files", &b.files),
            line("Declarations", &declarations),
            line("Most used from other boxes", &top),
            line("Arrows out", &arrows(&|a| a.from == b.id)),
            line("Arrows in", &arrows(&|a| a.to == b.id)),
            line("Omitted out", &omitted(&|o| o.from == b.id)),
            line("Omitted in", &omitted(&|o| o.to == b.id)),
            (b.unresolved_calls != 0)
                .then(|| format!("- **Gaps**: {} unresolved calls", b.unresolved_calls)),
        ];
        lines.into_iter().flatten().collect::<Vec<_>>().join("\n")
    }
}
