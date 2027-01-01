use archlens_core::{
    ExecutionContext, ExecutionProcedure, ExecutionSnapshot, MessageLink, ReviewViewsData,
};
use archlens_report_model::records::FlowSide;
use indexmap::{IndexMap, IndexSet};

pub(super) const SIDES: [FlowSide; 2] = [FlowSide::Base, FlowSide::Head];

// @topic points-to-execution
/// `main` for a browser main thread, else the entry file's name without its script extension.
pub fn context_alias(context: &ExecutionContext) -> String {
    if context.kind == "browser-main" {
        return "main".to_owned();
    }
    let name = context.entry_file.rsplit('/').next().unwrap_or_default();
    match name.rsplit_once('.') {
        Some((stem, extension)) if is_script_extension(extension) => stem.to_owned(),
        _ => name.to_owned(),
    }
}

// @topic points-to-execution
#[derive(Clone, Debug, PartialEq)]
pub struct Caller {
    pub from: String,
    pub file: String,
    pub line: u32,
    pub via: String,
    pub contexts: Vec<String>,
}

// @topic points-to-execution
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Loc {
    pub file: String,
    pub line: u32,
}

// @topic points-to-execution
/// A worker message with its alias and resolved ends.
#[derive(Clone, Debug)]
pub struct Message {
    pub link: MessageLink,
    pub alias: String,
    pub from: Option<String>,
    pub to: Option<String>,
    pub send: Option<Loc>,
    pub receive: Option<Loc>,
    pub payload: Option<String>,
    pub transfer: Option<Vec<String>>,
}

// @topic points-to-execution
#[derive(Clone, Debug, Default)]
pub struct SideFacts {
    pub aliases: IndexSet<String>,
    pub reach: IndexMap<String, IndexSet<String>>,
    pub reachable_procedures: IndexMap<String, IndexSet<String>>,
    pub procedures: Vec<ExecutionProcedure>,
    pub callers: IndexMap<String, Vec<Caller>>,
    pub messages: Vec<Message>,
}

pub(super) fn extension(path: &str) -> Option<&str> {
    path.rsplit_once('.').map(|(_, extension)| extension)
}

/// `[cm]?[jt]sx?`, the extensions of TypeScript and JavaScript files.
fn is_script_extension(extension: &str) -> bool {
    let rest = extension.strip_prefix(['c', 'm']).unwrap_or(extension);
    matches!(rest, "js" | "jsx" | "ts" | "tsx")
}

pub(super) fn snapshot(data: &ReviewViewsData, side: FlowSide) -> Option<&ExecutionSnapshot> {
    data.execution.as_ref().map(|ex| match side {
        FlowSide::Base => &ex.base,
        FlowSide::Head => &ex.head,
    })
}

pub(super) fn side_facts(data: &ReviewViewsData, side: FlowSide) -> SideFacts {
    let Some(ex) = snapshot(data, side) else {
        return SideFacts::default();
    };
    let alias: IndexMap<&str, String> = ex
        .contexts
        .iter()
        .map(|c| (c.id.as_str(), context_alias(c)))
        .collect();
    let file_of: IndexMap<&str, &str> = ex
        .procedures
        .iter()
        .map(|p| (p.id.as_str(), p.file.as_str()))
        .collect();
    let mut facts = SideFacts {
        aliases: alias.values().cloned().collect(),
        procedures: ex.procedures.clone(),
        ..SideFacts::default()
    };
    for r in &ex.reachable {
        // A row naming a context the snapshot does not list reaches no lane.
        let Some(a) = alias.get(r.context_id.as_str()) else {
            continue;
        };
        let file = file_of
            .get(r.procedure_id.as_str())
            .copied()
            .unwrap_or_else(|| r.procedure_id.split('#').next().unwrap_or_default());
        facts
            .reach
            .entry(a.clone())
            .or_default()
            .insert(file.to_owned());
        facts
            .reachable_procedures
            .entry(a.clone())
            .or_default()
            .insert(r.procedure_id.clone());
        let Some(from) = r.from_procedure.as_ref().filter(|f| !f.is_empty()) else {
            continue;
        };
        let callers = facts.callers.entry(r.procedure_id.clone()).or_default();
        let hit = callers
            .iter_mut()
            .find(|c| c.from == *from && c.file == r.location.file && c.line == r.location.line);
        match hit {
            Some(hit) if hit.contexts.contains(a) => {}
            Some(hit) => hit.contexts.push(a.clone()),
            None => callers.push(Caller {
                from: from.clone(),
                file: r.location.file.clone(),
                line: r.location.line,
                via: r.via.clone(),
                contexts: vec![a.clone()],
            }),
        }
    }
    let events: IndexMap<&str, _> = ex.events.iter().map(|e| (e.id.as_str(), e)).collect();
    let loc = |id: &str| {
        events.get(id).map(|e| Loc {
            file: e.location.file.clone(),
            line: e.location.line,
        })
    };
    facts.messages = ex
        .messages
        .iter()
        .enumerate()
        .map(|(i, m)| {
            let send = events.get(m.send_id.as_str());
            Message {
                link: m.clone(),
                alias: format!("m{}", i + 1),
                from: alias.get(m.source_context.as_str()).cloned(),
                to: alias.get(m.target_context.as_str()).cloned(),
                send: loc(&m.send_id),
                receive: loc(&m.receive_id),
                payload: send.and_then(|e| e.payload.clone()),
                transfer: send.and_then(|e| e.transfer.clone()),
            }
        })
        .collect();
    facts
}
