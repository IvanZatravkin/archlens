//! @feature native-rust-engine-port

use std::path::Path;
use std::process::ExitCode;

use archlens_cli::{commands, print_error_line};

fn main() -> ExitCode {
    let mut args = std::env::args_os().map(|a| a.to_string_lossy().into_owned());
    let program = args.next().unwrap_or_default();
    let mut args: Vec<String> = args.collect();
    // Invoked through a link such as `archlens-<command>`, or as `archlens <command>`.
    let linked = Path::new(&program)
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(|name| name.strip_prefix("archlens-"))
        .and_then(commands::find);
    let found = linked.or_else(|| {
        let found = args.first().and_then(|name| commands::find(name))?;
        args.remove(0);
        Some(found)
    });
    let Some(command) = found else {
        print_error_line("Usage: archlens <command> [options]");
        return ExitCode::FAILURE;
    };
    let result = if command.needs_large_stack() {
        archlens_tsrs::with_ts_stack(|| command.run(&args))
    } else {
        command.run(&args)
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            if !message.is_empty() {
                print_error_line(&message);
            }
            ExitCode::FAILURE
        }
    }
}
