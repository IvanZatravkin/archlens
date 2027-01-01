use super::{cache::ReportCache, capture};

use std::io::{ErrorKind, Write};

use archlens_core::config::UserConfig;
use archlens_query::{EngineQuery, QueryResult};
use archlens_report::engine_anchor::{EnabledParsers, ReportCheckOptions, open_report_engine};
use archlens_report::facts::{render_facts_text, report_facts};
use archlens_report_model::model::FlowSide;
use archlens_report_render::{GroupedLimit, LimitEntry, group_query_limits};
use archlens_store::cache::{read_cached_facts, touch_cached_bundle};
use serde_json::Value;

use crate::args::ParsedArgs;
use crate::query::{ReportDemand, enabled_parsers, history_limit, read_query};
use crate::timings::PhaseReporter;

pub(super) fn run(
    args: &ParsedArgs,
    config: &UserConfig,
    cache: &mut ReportCache,
    phases: &mut PhaseReporter,
) -> Result<u8, String> {
    let query = args.non_empty("query").map(read_query).transpose()?;
    let has_query = query.is_some();
    let demand = ReportDemand::for_facts(query.as_ref());
    let uses_history = demand.history;
    if uses_history && args.non_empty("base").is_none() {
        return Err("A Git history query requires --base.".to_string());
    }
    let identity = capture::resolve_identity(args, config, cache)?;
    if uses_history && identity.is_none() {
        return Err("A Git history query requires a live --repo capture.".to_string());
    }
    let key = identity.as_ref().and_then(|identity| identity.key());
    if query.is_none()
        && let Some(key) = key
        && let Some(text) = read_cached_facts(&cache.layout, key, Some(&mut cache.stats))
    {
        write_facts(&text)?;
        touch_cached_bundle(&cache.layout, key, Some(&mut cache.stats));
        return Ok(0);
    }
    let (mut data, persist, raw) = capture::acquire_bundle(
        args,
        config,
        identity.as_ref(),
        true,
        &demand,
        cache,
        phases,
    )?;
    cache.persist_bundle(persist, &data);
    let history_path_prefix = if uses_history {
        Some(capture::attach_git_history(
            &mut data,
            identity.as_ref(),
            history_limit(args)?,
        )?)
    } else {
        None
    };
    let mut text = render_facts_text(&report_facts(&data), config.project.as_deref())
        .map_err(|error| error.0)?;
    if let Some(query) = query {
        let code = demand.head.code()
            || archlens_query::needs_project(&archlens_evidence::families(), &query);
        let options = ReportCheckOptions {
            values: demand.values.clone(),
            parsers: if code {
                enabled_parsers()
            } else {
                EnabledParsers::default()
            },
            tsconfig: if code { config.project.clone() } else { None },
            open_engine: Some(demand.open(raw, history_path_prefix)),
            ..ReportCheckOptions::default()
        };
        let engine = open_report_engine(&data, FlowSide::Head, Some(&options))
            .ok_or("No query engine is available for this capture.")?;
        let result = engine
            .query_all(&query)
            .map_err(|error| format!("{}: {}", error.code, error.message))?;
        text.push('\n');
        text.push_str(&render_query_facts(&result, &engine));
    }
    write_facts(&text)?;
    if !has_query && let Some(key) = key {
        cache.write_facts(key, &text);
    }
    Ok(0)
}

fn render_query_facts(result: &QueryResult, engine: &archlens_engine::graph::Engine) -> String {
    let mut lines = vec![
        "Query rows:".to_string(),
        "file\tname\tattributes".to_string(),
    ];
    lines.extend(result.items.iter().map(|item| {
        format!(
            "{}\t{}\t{}",
            item.location.file,
            item.name.as_deref().unwrap_or_default(),
            item.attrs
                .as_ref()
                .map_or_else(|| "{}".to_string(), Value::to_string)
        )
    }));
    let mut in_question: Vec<&str> = Vec::new();
    for item in &result.items {
        in_question.push(&item.location.file);
        in_question.push(&item.id);
    }
    for gap in &result.unmeasured {
        for id in &gap.ids {
            in_question.push(id.as_str());
            if let Some(entity) = engine.entity(id)
                && !entity.location.file.is_empty()
            {
                in_question.push(entity.location.file.as_str());
            }
        }
    }
    let limit_entries = result.limits.iter().map(|limit| LimitEntry {
        provider: &limit.provider,
        detail: &limit.detail,
    });
    for grouped in group_query_limits(limit_entries, &in_question) {
        match grouped {
            GroupedLimit::Single { provider, detail } => {
                lines.push(format!("gap\t{provider}\t{detail}"));
            }
            GroupedLimit::Group {
                provider,
                reason,
                count,
                examples,
            } => {
                let sample = examples.join("; ");
                let rest = count - examples.len();
                lines.push(format!(
                    "gap\t{provider}\t{reason} ({count}; e.g. {sample}; +{rest} more)"
                ));
            }
        }
    }
    lines.extend(result.unmeasured.iter().flat_map(|gap| {
        gap.ids
            .iter()
            .map(move |id| format!("not measured\t{}\t{}\t{id}", gap.provider, gap.name))
    }));
    lines.join("\n")
}

fn write_facts(text: &str) -> Result<(), String> {
    let mut out = std::io::stdout();
    out.write_all(text.as_bytes())
        .and_then(|()| out.flush())
        .map_err(|error| match error.kind() {
            ErrorKind::BrokenPipe => "write EPIPE".to_string(),
            _ => error.to_string(),
        })
}
