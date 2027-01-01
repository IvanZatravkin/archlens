//! `archlens-serve`, as `src/cli/serve.ts`. Every failure is worded as `String(error)`.

use super::StackPolicy;

use std::io;
use std::path::Path;

use archlens_core::js::to_number;
use archlens_store::review_index::ReviewIndex;
use archlens_store::review_store::ReviewStoreError;
use tokio::net::TcpListener;

use crate::args::{OptionKind, parse_args};
use crate::print_line;
use crate::server::{Timeouts, render_page, serve};

pub(super) const STACK_POLICY: StackPolicy = StackPolicy::Current;

const HELP: &str = "node dist/cli/serve.js --report reviews/current [--port 0]\nThe report directory is the --out of archlens-review.\nRead-only 127.0.0.1 viewer; source and flow load only when requested. No target execution.";

pub(super) fn help() -> String {
    HELP.to_string()
}

// @topic review-tree-partitioning
pub fn run(args: &[String]) -> Result<(), String> {
    let parsed = parse_args(
        args,
        &[
            ("report", OptionKind::String),
            ("port", OptionKind::String),
            ("help", OptionKind::Boolean),
        ],
    )
    .map_err(argument_error)?;
    if parsed.flag("help") {
        print_line(&help());
        return Ok(());
    }
    let report = parsed
        .non_empty("report")
        .ok_or("Error: --report is required")?;
    let index = ReviewIndex::open(Path::new(report)).map_err(report_error)?;
    let port = port_of(parsed.value("port"))?;
    let assets = crate::viewer_assets()
        .ok_or("Error: This build has no viewer; run pnpm run build before cargo build.")?;
    let uncompressed = std::env::var("ARCHLENS_UNCOMPRESSED").is_ok_and(|value| value == "1");
    let page = render_page(&index, &assets, uncompressed).map_err(|e| format!("Error: {e}"))?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("Error: {e}"))?;
    runtime.block_on(async {
        let listener = listen(port).await?;
        let address = listener.local_addr().map_err(|e| format!("Error: {e}"))?;
        // Before the address is printed, so that no one who read it can signal too early.
        let shutdown = stop_signal().map_err(|e| format!("Error: {e}"))?;
        print_line(&format!(
            "Local workspace: http://{address}/\nRead-only. Keep this terminal open; Ctrl+C stops the service."
        ));
        serve(listener, index, page, Timeouts::default(), shutdown)
            .await
            .map_err(|e| format!("Error: {e}"))
    })
}

/// Resolves on SIGINT or SIGTERM, both caught from the moment this returns.
#[cfg(unix)]
fn stop_signal() -> io::Result<impl Future<Output = ()> + Send + 'static> {
    use tokio::signal::unix::{SignalKind, signal};
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut terminate = signal(SignalKind::terminate())?;
    Ok(async move {
        tokio::select! {
            _ = interrupt.recv() => {}
            _ = terminate.recv() => {}
        }
    })
}

#[cfg(not(unix))]
fn stop_signal() -> io::Result<impl Future<Output = ()> + Send + 'static> {
    Ok(async {
        let _ = tokio::signal::ctrl_c().await;
    })
}

async fn listen(port: u16) -> Result<TcpListener, String> {
    TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|error| {
            let reason = match error.kind() {
                io::ErrorKind::AddrInUse => "EADDRINUSE: address already in use".to_string(),
                io::ErrorKind::PermissionDenied => "EACCES: permission denied".to_string(),
                _ => error.to_string(),
            };
            format!("Error: listen {reason} 127.0.0.1:{port}")
        })
}

/// `Number(values.port ?? 0)`, and the range `serveReview` takes.
fn port_of(value: Option<&str>) -> Result<u16, String> {
    let number = value.map_or(0.0, to_number);
    if number.fract() == 0.0 && (0.0..=65535.0).contains(&number) {
        Ok(number as u16)
    } else {
        Err("Error: port must be 0..65535".to_string())
    }
}

/// The error `parseArgs` throws, with its code.
fn argument_error(message: String) -> String {
    let code = if message.starts_with("Unknown option") {
        "UNKNOWN_OPTION"
    } else if message.starts_with("Unexpected argument") {
        "UNEXPECTED_POSITIONAL"
    } else {
        "INVALID_OPTION_VALUE"
    };
    format!("TypeError [ERR_PARSE_ARGS_{code}]: {message}")
}

/// A report that `JSON.parse` refuses throws a `SyntaxError`; every other refusal is an `Error`.
fn report_error(error: ReviewStoreError) -> String {
    let message = error.to_string();
    let syntax = message.ends_with("is not valid JSON")
        || message.contains(" in JSON at position ")
        || message == "Unexpected end of JSON input";
    format!(
        "{}: {message}",
        if syntax { "SyntaxError" } else { "Error" }
    )
}

#[cfg(test)]
mod tests {
    //! The texts are what `node dist/cli/serve.js` prints for the same arguments.
    use super::*;

    fn refusal(args: &[&str]) -> String {
        let args: Vec<String> = args.iter().map(ToString::to_string).collect();
        run(&args).unwrap_err()
    }

    #[test]
    fn bad_arguments_fail_with_the_texts_of_node() {
        for (args, text) in [
            (
                &["--x"][..],
                "TypeError [ERR_PARSE_ARGS_UNKNOWN_OPTION]: Unknown option '--x'",
            ),
            (
                &["--report"],
                "TypeError [ERR_PARSE_ARGS_INVALID_OPTION_VALUE]: Option '--report <value>' argument missing",
            ),
            (
                &["p"],
                "TypeError [ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL]: Unexpected argument 'p'. This command does not take positional arguments",
            ),
            (&["--report="], "Error: --report is required"),
            (
                &["--report", "/nope", "--port", "70000"],
                "Error: ENOENT: no such file or directory, stat '/nope'",
            ),
        ] {
            assert_eq!(refusal(args), text);
        }
        assert_eq!(port_of(Some("0x50")), Ok(80));
        for port in ["70000", "1.5", "-1", "a"] {
            assert_eq!(
                port_of(Some(port)),
                Err("Error: port must be 0..65535".to_string())
            );
        }
    }

    #[tokio::test]
    async fn a_taken_port_is_named() {
        let taken = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = taken.local_addr().unwrap().port();
        assert_eq!(
            listen(port).await.unwrap_err(),
            format!("Error: listen EADDRINUSE: address already in use 127.0.0.1:{port}")
        );
    }
}
