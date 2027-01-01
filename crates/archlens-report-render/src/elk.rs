use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use rquickjs::{CatchResultExt, CaughtError, Context, Function, Runtime};
use serde_json::Value;

use archlens_report_model::doc::ReportFileError;

const LAYOUT_TIME_LIMIT: Duration = Duration::from_secs(60);
const LAYOUT_MEMORY_LIMIT: usize = 256 * 1024 * 1024;

const SHIM: &str = r#"
globalThis.__timerSeq = 1;
globalThis.__timers = [];
globalThis.setTimeout = function (fn) {
    var id = globalThis.__timerSeq++;
    globalThis.__timers.push({ id: id, fn: fn });
    return id;
};
globalThis.clearTimeout = function (id) {
    for (var i = 0; i < globalThis.__timers.length; i++) {
        if (globalThis.__timers[i].id === id) { globalThis.__timers.splice(i, 1); break; }
    }
};
globalThis.__flushTimers = function () {
    var ran = 0;
    while (globalThis.__timers.length > 0) {
        var timer = globalThis.__timers.shift();
        ran++;
        timer.fn();
    }
    return ran;
};
globalThis.console = { log: function () {}, warn: function () {}, error: function () {}, err: function () {} };
"#;

const RUNNER: &str = r#"
globalThis.__elk = new __elkModule.exports();
globalThis.__formatLayoutError = function (error) {
    var message = String(error && error.message ? error.message : error);
    var stack = error && error.stack ? String(error.stack) : "";
    return stack ? message + "\n" + stack : message;
};
globalThis.__startLayout = function (inputJson) {
    globalThis.__layoutDone = false;
    globalThis.__layoutResult = null;
    globalThis.__layoutError = null;
    try {
        globalThis.__elk.layout(JSON.parse(inputJson)).then(
            function (result) {
                globalThis.__layoutResult = JSON.stringify(result);
                globalThis.__layoutDone = true;
            }
        ).catch(function (error) {
            globalThis.__layoutError = globalThis.__formatLayoutError(error);
            globalThis.__layoutDone = true;
        });
    } catch (error) {
        globalThis.__layoutError = globalThis.__formatLayoutError(error);
        globalThis.__layoutDone = true;
    }
};
globalThis.__clearLayout = function () {
    globalThis.__layoutResult = null;
    globalThis.__layoutError = null;
    globalThis.__layoutDone = false;
};
"#;

struct Engine {
    runtime: Runtime,
    context: Context,
}

/// One lazy QuickJS runtime reused by every picture in a report render.
pub(crate) struct ElkLayout {
    source: Option<&'static str>,
    engine: Option<Engine>,
}

impl ElkLayout {
    pub(crate) fn embedded() -> Self {
        Self::from_source(super::embedded_elkjs())
    }

    fn from_source(source: Option<&'static str>) -> Self {
        Self {
            source,
            engine: None,
        }
    }

    pub(crate) fn layout(
        &mut self,
        picture: &str,
        graph: &Value,
    ) -> Result<Value, ReportFileError> {
        self.layout_with_limits(picture, graph, LAYOUT_TIME_LIMIT, LAYOUT_MEMORY_LIMIT)
    }

    fn layout_with_limits(
        &mut self,
        picture: &str,
        graph: &Value,
        time_limit: Duration,
        memory_limit: usize,
    ) -> Result<Value, ReportFileError> {
        let source = self.source.ok_or_else(|| {
            ReportFileError(format!(
                "Cannot lay out {picture}: missing elkjs bundle at node_modules/elkjs/lib/elk.bundled.js; install workspace dependencies with pnpm install"
            ))
        })?;
        if self.engine.is_none() {
            self.engine = Some(load_engine(source).map_err(|error| {
                ReportFileError(format!("Cannot load elkjs for {picture}: {error}"))
            })?);
        }

        let result = self
            .engine
            .as_ref()
            .expect("engine was loaded above")
            .run_layout_with_limits(graph, time_limit, memory_limit);
        let result = match result {
            Err(LayoutFailure::Timeout) => {
                self.engine = None;
                return Err(ReportFileError(format!(
                    "Cannot lay out {picture}: elkjs exceeded its {time_limit:?} time limit"
                )));
            }
            Err(LayoutFailure::Memory) => {
                self.engine = None;
                let mebibytes = 1024 * 1024;
                let limit = if memory_limit >= mebibytes {
                    format!("{} MiB", memory_limit / mebibytes)
                } else {
                    format!("{memory_limit} bytes")
                };
                return Err(ReportFileError(format!(
                    "Cannot lay out {picture}: elkjs exceeded its {limit} per-layout memory limit"
                )));
            }
            Err(LayoutFailure::Engine(error)) => {
                return Err(ReportFileError(format!(
                    "Cannot lay out {picture}: elkjs failed: {error}"
                )));
            }
            Ok(result) => result,
        };
        validate_layout(graph, result).map_err(|error| {
            ReportFileError(format!(
                "Cannot draw {picture}: invalid elkjs answer: {error}"
            ))
        })
    }
}

enum LayoutFailure {
    Timeout,
    Memory,
    Engine(String),
}

impl Engine {
    fn run_layout_with_limits(
        &self,
        graph: &Value,
        time_limit: Duration,
        memory_limit: usize,
    ) -> Result<Value, LayoutFailure> {
        let input = serde_json::to_string(graph)
            .map_err(|error| LayoutFailure::Engine(format!("serialize input: {error}")))?;
        let current = self.runtime.memory_usage().malloc_size.max(0) as usize;
        self.runtime
            .set_memory_limit(current.saturating_add(memory_limit));
        let deadline = Instant::now() + time_limit;
        let interrupted = Arc::new(AtomicBool::new(false));
        let interrupted_handler = Arc::clone(&interrupted);
        self.runtime.set_interrupt_handler(Some(Box::new(move || {
            if Instant::now() >= deadline {
                interrupted_handler.store(true, Ordering::Relaxed);
                true
            } else {
                false
            }
        })));

        let result = self.run_layout_until_done(&input, deadline);
        self.runtime.set_interrupt_handler(None);
        if interrupted.load(Ordering::Relaxed) || (result.is_err() && Instant::now() >= deadline) {
            return Err(LayoutFailure::Timeout);
        }
        result.map_err(|error| {
            if error.to_ascii_lowercase().contains("out of memory") {
                LayoutFailure::Memory
            } else {
                LayoutFailure::Engine(error)
            }
        })
    }

    fn run_layout_until_done(&self, input: &str, deadline: Instant) -> Result<Value, String> {
        self.context.with(|ctx| -> Result<(), String> {
            let start: Function = ctx
                .globals()
                .get("__startLayout")
                .map_err(|error| format!("get layout bridge: {error}"))?;
            start
                .call::<_, ()>((input,))
                .catch(&ctx)
                .map_err(|error| match error {
                    // QuickJS can leave null as the thrown value if OOM prevents allocating its Error.
                    CaughtError::Value(value) if value.is_null() => "out of memory".to_string(),
                    error => error.to_string(),
                })
        })?;

        loop {
            if Instant::now() >= deadline {
                return Err("layout time limit exceeded".to_string());
            }
            let (done, error, result) = self.context.with(|ctx| -> Result<_, String> {
                let done = ctx
                    .globals()
                    .get("__layoutDone")
                    .map_err(|error| format!("read layout state: {error}"))?;
                if done {
                    let error: Option<String> = ctx
                        .globals()
                        .get("__layoutError")
                        .map_err(|error| format!("read layout error: {error}"))?;
                    let result: Option<String> = ctx
                        .globals()
                        .get("__layoutResult")
                        .map_err(|error| format!("read layout result: {error}"))?;
                    Ok((true, error, result))
                } else {
                    ctx.drain_jobs()
                        .map_err(|error| format!("drain jobs: {error}"))?;
                    let flush: Function = ctx
                        .globals()
                        .get("__flushTimers")
                        .map_err(|error| format!("get timer bridge: {error}"))?;
                    let _: u32 = flush
                        .call(())
                        .catch(&ctx)
                        .map_err(|error| error.to_string())?;
                    Ok((false, None, None))
                }
            })?;
            if done {
                self.context.with(|ctx| {
                    let clear: Function = ctx
                        .globals()
                        .get("__clearLayout")
                        .map_err(|error| error.to_string())?;
                    clear
                        .call::<_, ()>(())
                        .catch(&ctx)
                        .map_err(|error| error.to_string())
                })?;
                if let Some(error) = error {
                    return Err(format!("ELK rejected the graph: {error}"));
                }
                let result = result.ok_or_else(|| "ELK returned no result".to_string())?;
                return serde_json::from_str(&result)
                    .map_err(|error| format!("parse ELK answer: {error}"));
            }
        }
    }
}

fn load_engine(source: &str) -> Result<Engine, String> {
    let runtime = Runtime::new().map_err(|error| format!("create runtime: {error}"))?;
    let context = Context::full(&runtime).map_err(|error| format!("create context: {error}"))?;
    let mut wrapped = String::with_capacity(source.len() + 512);
    wrapped.push_str("var __elkModule = { exports: {} };\n");
    wrapped.push_str("(function (module, exports, require) {\n");
    wrapped.push_str("var global = globalThis; var self = undefined; var document = undefined;\n");
    wrapped.push_str(source);
    wrapped.push_str("\n})(__elkModule, __elkModule.exports, function (id) { throw new Error('External worker module blocked: ' + id); });\n");
    context.with(|ctx| -> Result<(), String> {
        ctx.eval::<(), _>(SHIM)
            .catch(&ctx)
            .map_err(|error| format!("initialize bridge: {error}"))?;
        ctx.eval::<(), _>(wrapped)
            .catch(&ctx)
            .map_err(|error| format!("load elk.bundled.js: {error}"))?;
        ctx.eval::<(), _>(RUNNER)
            .catch(&ctx)
            .map_err(|error| format!("initialize layout bridge: {error}"))
    })?;
    Ok(Engine { runtime, context })
}

fn validate_layout(input: &Value, output: Value) -> Result<Value, String> {
    let children = output
        .get("children")
        .and_then(Value::as_array)
        .ok_or_else(|| "ELK omitted children".to_string())?;
    let edges = output
        .get("edges")
        .and_then(Value::as_array)
        .ok_or_else(|| "ELK omitted edges".to_string())?;
    validate_children(input, children)?;
    validate_edges(input, edges)?;
    Ok(output)
}

fn by_id<'a>(items: &'a [Value], id: &str, kind: &str) -> Result<&'a Value, String> {
    items
        .iter()
        .find(|item| item.get("id").and_then(Value::as_str) == Some(id))
        .ok_or_else(|| format!("ELK omitted {kind} {id}"))
}

fn validate_children(input: &Value, output: &[Value]) -> Result<(), String> {
    let expected = input
        .get("children")
        .and_then(Value::as_array)
        .into_iter()
        .flatten();
    for wanted in expected {
        let id = wanted
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "input child has no id".to_string())?;
        let child = by_id(output, id, "child")?;
        let ports = wanted
            .get("ports")
            .and_then(Value::as_array)
            .into_iter()
            .flatten();
        let output_ports = child
            .get("ports")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default();
        for port in ports {
            let port_id = port
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| format!("input child {id} has a port without an id"))?;
            by_id(output_ports, port_id, "port")?;
        }
        validate_children(
            wanted,
            child
                .get("children")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or_default(),
        )?;
    }
    Ok(())
}

fn validate_edges(input: &Value, output: &[Value]) -> Result<(), String> {
    let expected = input
        .get("edges")
        .and_then(Value::as_array)
        .into_iter()
        .flatten();
    for wanted in expected {
        let id = wanted
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "input edge has no id".to_string())?;
        let edge = by_id(output, id, "edge")?;
        if edge.get("sections").and_then(Value::as_array).is_none() {
            return Err(format!("ELK edge {id} has no sections"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
