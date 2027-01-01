use std::collections::HashSet;

use archlens_core::js::locale_compare;
use archlens_core::model::{ExecutionContext, Location};
use archlens_tsrs::TsSession;
use archlens_types::EngineSnapshot;
use archlens_types::{NodeId, SyntaxKind};
use indexmap::IndexSet;

mod entry_bindings;

pub(super) use entry_bindings::{bind_pattern, record_bindings};

use super::bindings::BindingState;
use super::gaps;
use super::html::html_module_scripts;
use super::index::CompilerIndex;
use super::invocation::Invocation;
use super::keys::{exec_key, exec_key_idx};
use super::options::{ExecutionEntry, ExecutionOptions};
use super::pass_state::PassState;
use super::paths::{is_html_file, is_url_scheme_or_protocol_rel};
use super::reach::ReachSpec;
use super::round::Round;
use super::syntax::is_global_symbol;
use super::values::ValueState;

struct EntrySeed {
    entry: ExecutionEntry,
    source: &'static str,
    location: Option<Location>,
}

fn entry_context(seed: &EntrySeed, id: String, mode: &str, location: Location) -> ExecutionContext {
    let entry = &seed.entry;
    let label = entry
        .label
        .clone()
        .unwrap_or_else(|| match entry.kind.as_str() {
            "browser-main" => "Main".into(),
            "node-main" => "Node main".into(),
            _ => entry.file.clone(),
        });
    ExecutionContext {
        id,
        label,
        kind: entry.kind.clone(),
        mode: mode.to_string(),
        entry_file: entry.file.clone(),
        parent_id: None,
        entry_source: seed.source.to_string(),
        location: Some(location),
        family: false,
    }
}

fn seed_entry(
    state: &mut PassState,
    round: &mut Round,
    index: &mut CompilerIndex,
    bindings: &mut BindingState,
    session: &mut TsSession<'_>,
    seed: &EntrySeed,
    unique: &mut HashSet<String>,
) {
    let entry = &seed.entry;
    let mode = entry.mode.as_deref().unwrap_or(&entry.file);
    let symbol = entry.symbol.as_deref().unwrap_or("module");
    if !unique.insert(exec_key(&[mode, &entry.kind, &entry.file, symbol])) {
        return;
    }
    let module = format!("{}#file", entry.file);
    let Some((module_node, module_location)) = index
        .contains_source(&entry.file)
        .then(|| index.procedure(&module))
        .flatten()
        .map(|procedure| (procedure.node, procedure.fact.location.clone()))
    else {
        let detail = format!("Configured runtime entry is not captured: {}", entry.file);
        let (gap, gap_round) = gaps::execution_gap(
            session,
            "missing-entry",
            &detail,
            "",
            None,
            None,
            round.number(),
        );
        state.record_gap(gap, gap_round);
        return;
    };
    let location = seed.location.clone().unwrap_or(module_location);
    let id = format!("entry:{}", exec_key(&[mode, &entry.kind]));
    let context = entry_context(seed, id.clone(), mode, location.clone());
    if !state.add_context(session, context, round) {
        return;
    }
    let configured = seed.source == "configuration";
    state.reach(
        ReachSpec {
            known_procedure: index.procedure(&module).is_some(),
            context: &id,
            procedure: &module,
            via: "entry",
            location,
            from: None,
            trigger: "module initialization",
            policy: configured,
        },
        round,
    );
    let Some(symbol) = entry.symbol.as_deref().filter(|symbol| !symbol.is_empty()) else {
        return;
    };
    // The first declaration of that name in source order.
    let found = index
        .procedures()
        .filter(|procedure| {
            procedure.fact.file == entry.file
                && procedure.fact.name == symbol
                && procedure.fact.kind != "module"
        })
        .min_by_key(|procedure| (procedure.fact.location.line, procedure.fact.location.column))
        .map(|procedure| {
            (
                procedure.fact.id.clone(),
                procedure.fact.location.clone(),
                procedure.node,
                procedure.is_fn,
            )
        });
    let Some((procedure, location, node, is_fn)) = found else {
        let detail = format!("Configured callable not found: {} / {symbol}", entry.file);
        let invocation = Invocation {
            context: id,
            procedure: module,
        };
        let ast_key = index.ast_key(session, module_node);
        let (gap, gap_round) = gaps::execution_gap(
            session,
            "missing-entry-symbol",
            &detail,
            &ast_key,
            Some(module_node),
            Some(&invocation),
            round.number(),
        );
        state.record_gap(gap, gap_round);
        return;
    };
    state.reach(
        ReachSpec {
            known_procedure: index.procedure(&procedure).is_some(),
            context: &id,
            procedure: &procedure,
            via: "entry",
            location,
            from: None,
            trigger: "configured callable entry (possible invocation)",
            policy: true,
        },
        round,
    );
    if is_fn {
        let parameters = session.ast().node_parameters(node);
        for index in 0..parameters.len() {
            bindings.add_default(super::keys::exec_key_idx(&[&id, &procedure], index));
        }
    }
}

pub(super) fn seed_entries(
    state: &mut PassState,
    round: &mut Round,
    index: &mut CompilerIndex,
    bindings: &mut BindingState,
    session: &mut TsSession<'_>,
    snapshot: &EngineSnapshot,
    options: &ExecutionOptions,
) {
    let mut entries: Vec<EntrySeed> = options
        .entries()
        .iter()
        .map(|entry| EntrySeed {
            entry: entry.clone(),
            source: "configuration",
            location: None,
        })
        .collect();
    let mut html_files: Vec<(&String, &String)> = snapshot
        .files
        .iter()
        .filter(|(path, _)| options.discover_html() && is_html_file(path))
        .collect();
    // Entry order decides which contexts fit under the limit.
    html_files.sort_by(|left, right| locale_compare(left.0, right.0));
    for (file_path, text) in html_files {
        for matched in html_module_scripts(text) {
            if is_url_scheme_or_protocol_rel(&matched.src) {
                continue;
            }
            let (base_dir, specifier) = if let Some(stripped) = matched.src.strip_prefix('/') {
                ("index.html", stripped)
            } else {
                (file_path.as_str(), matched.src.as_str())
            };
            if let Some(resolved) = index.known_path(specifier, base_dir) {
                let mode = format!("HTML {file_path}");
                state.set_html_origin(mode.clone(), file_path.clone());
                let start_line = text[..matched.start].matches('\n').count() as u32 + 1;
                let end_line = text[..matched.end].matches('\n').count() as u32 + 1;
                entries.push(EntrySeed {
                    entry: ExecutionEntry {
                        file: resolved,
                        symbol: None,
                        kind: "browser-main".into(),
                        label: Some("Main".into()),
                        mode: Some(mode),
                    },
                    source: "html-script",
                    location: Some(Location {
                        file: file_path.clone(),
                        line: start_line,
                        end_line,
                        column: 1,
                        end_column: None,
                        start: None,
                        end: None,
                    }),
                });
            } else {
                let detail = format!(
                    "HTML module script {} in {file_path} is not captured.",
                    matched.src
                );
                let (gap, gap_round) = gaps::execution_gap(
                    session,
                    "missing-entry",
                    &detail,
                    "",
                    None,
                    None,
                    round.number(),
                );
                state.record_gap(gap, gap_round);
            }
        }
    }
    let mut unique_entries = HashSet::new();
    for seed in &entries {
        seed_entry(
            state,
            round,
            index,
            bindings,
            session,
            seed,
            &mut unique_entries,
        );
    }
    if entries.is_empty() && index.procedures().next().is_some() {
        let (gap, gap_round) = gaps::execution_gap(
            session,
            "entry-required",
            "No runtime entries established. Configure execution.entries or capture HTML module-script entries; import roots are not assumed to be Main.",
            "",
            None,
            None,
            round.number(),
        );
        state.record_gap(gap, gap_round);
    }
}

pub(super) struct InvokeRequest<'a> {
    pub(super) target: &'a str,
    pub(super) args: &'a [IndexSet<String>],
    pub(super) invocation: &'a Invocation,
    pub(super) node: NodeId,
    pub(super) via: &'a str,
    pub(super) this_arg: &'a IndexSet<String>,
    pub(super) trigger: &'a str,
    pub(super) policy: bool,
}

pub(super) fn invoke(
    state: &mut PassState,
    round: &mut Round,
    compiler_index: &mut CompilerIndex,
    values: &mut ValueState,
    bindings: &mut BindingState,
    session: &mut TsSession<'_>,
    request: InvokeRequest<'_>,
) {
    let InvokeRequest {
        target,
        args,
        invocation,
        node,
        via,
        this_arg,
        trigger,
        policy,
    } = request;
    let Some((proc_node, is_fn)) = compiler_index
        .procedure(target)
        .map(|procedure| (procedure.node, procedure.is_fn))
    else {
        return;
    };
    let location = Location::from(&session.node_span(node));
    state.reach(
        ReachSpec {
            known_procedure: compiler_index.procedure(target).is_some(),
            context: &invocation.context,
            procedure: target,
            via,
            location,
            from: Some(&invocation.procedure),
            trigger,
            policy,
        },
        round,
    );

    let receiver = if is_fn && session.read().node_kind(proc_node) == SyntaxKind::ArrowFunction {
        values.environment(&format!("{}|lexical-this:{target}", invocation.context))
    } else {
        this_arg.clone()
    };
    values.add_environment(
        format!("{}|this:{target}", invocation.context),
        &receiver,
        round,
    );
    if !is_fn {
        return;
    }

    let parameters = session.ast().node_parameters(proc_node);
    let call_arguments = matches!(
        session.read().node_kind(node),
        SyntaxKind::CallExpression | SyntaxKind::NewExpression
    )
    .then(|| session.ast().node_call_arguments(node));
    let empty = IndexSet::new();
    let target_invocation = Invocation {
        context: invocation.context.clone(),
        procedure: target.to_string(),
    };
    for (parameter_index, parameter) in parameters.into_iter().enumerate() {
        let omitted = call_arguments.as_ref().is_none_or(|call_arguments| {
            parameter_index >= call_arguments.len()
                || is_global_symbol(session, call_arguments[parameter_index], "undefined")
        });
        if omitted {
            bindings.add_default(exec_key_idx(
                &[&invocation.context, target],
                parameter_index,
            ));
        }
        let incoming = args.get(parameter_index).unwrap_or(&empty);
        if let Some(parameter_name) = session.ast().node_declaration_name(parameter) {
            bind_pattern(
                compiler_index,
                values,
                round,
                session,
                parameter_name,
                incoming,
                &target_invocation,
            );
            let is_parameter_property =
                session
                    .read()
                    .node_modifiers(parameter)
                    .iter()
                    .any(|modifier| {
                        matches!(
                            modifier,
                            SyntaxKind::PublicKeyword
                                | SyntaxKind::PrivateKeyword
                                | SyntaxKind::ProtectedKeyword
                                | SyntaxKind::ReadonlyKeyword
                        )
                    });
            if is_parameter_property
                && session.read().node_kind(parameter_name) == SyntaxKind::Identifier
                && let Some(property_name) = session.read().node_literal_text(parameter_name)
            {
                for id in this_arg {
                    values.field(id, &property_name, incoming, round);
                }
            }
        }
    }
}
