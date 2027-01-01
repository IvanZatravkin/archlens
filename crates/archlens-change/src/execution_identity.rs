//! Port of `src/execution/identity.ts`.
//! @feature decision-and-execution-analysis

use std::cmp::Reverse;
use std::collections::BTreeMap;

use archlens_core::js::utf16_len;
use archlens_core::model::ExecutionSnapshot;

/// Rewrites an id that starts with a renamed path, the longest such path first.
pub(crate) fn renaming(renames: &BTreeMap<String, String>) -> impl Fn(&mut String) + '_ {
    let mut paths: Vec<&String> = renames.keys().collect();
    paths.sort_by_key(|path| Reverse(utf16_len(path)));
    move |id: &mut String| {
        let renamed = paths.iter().find_map(|path| {
            let rest = id.strip_prefix(path.as_str())?;
            rest.starts_with('#')
                .then(|| format!("{}{rest}", renames[*path]))
        });
        if let Some(renamed) = renamed {
            *id = renamed;
        }
    }
}

// @topic points-to-execution
/// Keeps review symbol ids aligned with Git rename correspondence. Source spans stay
/// revision-local, and context families keep their construction identity: a moved entry
/// shows as added and removed families, not as a proven migration.
pub fn canonicalize_execution(
    snapshot: &ExecutionSnapshot,
    renames: &BTreeMap<String, String>,
) -> ExecutionSnapshot {
    let canonical = renaming(renames);
    // An empty optional id is falsy in the source and becomes absent.
    let optional = |id: &mut Option<String>| {
        if let Some(mut value) = id.take().filter(|value| !value.is_empty()) {
            canonical(&mut value);
            *id = Some(value);
        }
    };

    let mut out = snapshot.clone();
    for procedure in &mut out.procedures {
        canonical(&mut procedure.id);
        optional(&mut procedure.symbol_id);
    }
    for reach in &mut out.reachable {
        canonical(&mut reach.procedure_id);
        optional(&mut reach.from_procedure);
    }
    for binding in &mut out.bindings {
        canonical(&mut binding.target_id);
        canonical(&mut binding.caller_id);
    }
    for event in &mut out.events {
        canonical(&mut event.procedure_id);
        optional(&mut event.callback_id);
    }
    for gap in &mut out.gaps {
        optional(&mut gap.procedure_id);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use archlens_core::model::{ExecutionProcedure, Location};

    #[test]
    fn execution_ids_follow_the_longest_renamed_path() {
        let procedure = |id: &str, symbol: &str| ExecutionProcedure {
            id: id.into(),
            symbol_id: Some(symbol.into()),
            name: "f".into(),
            file: "new/a.ts".into(),
            kind: "callable".into(),
            location: Location {
                file: "new/a.ts".into(),
                line: 1,
                end_line: 1,
                column: 1,
                end_column: None,
                start: None,
                end: None,
            },
        };
        let snapshot = ExecutionSnapshot {
            contexts: Vec::new(),
            procedures: vec![procedure("a.ts#f", ""), procedure("a.tsx#g", "a.ts#g")],
            reachable: Vec::new(),
            bindings: Vec::new(),
            events: Vec::new(),
            messages: Vec::new(),
            gaps: Vec::new(),
            complete: true,
            converged: true,
            passes: 1,
        };
        let renames = BTreeMap::from([("a.ts".to_string(), "old/a.ts".to_string())]);
        let out = canonicalize_execution(&snapshot, &renames);
        let ids: Vec<_> = out
            .procedures
            .iter()
            .map(|p| (p.id.as_str(), p.symbol_id.as_deref()))
            .collect();
        assert_eq!(ids, [("old/a.ts#f", None), ("a.tsx#g", Some("old/a.ts#g"))]);
    }
}
