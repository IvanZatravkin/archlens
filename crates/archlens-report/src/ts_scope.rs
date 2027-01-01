//! Port of `src/report/ts-scope.ts` and of `rootProjectFiles` in `facts.ts`.

use std::cell::OnceCell;
use std::collections::BTreeMap;

use archlens_core::util::assert_path;
use archlens_engine::graph::unavailable::UnavailableProvider;
use archlens_engine::snapshot::resolve_snapshot_tsconfig;
use archlens_lang_ts::graph::typescript::{LiveSession, TypeScriptProvider};
use archlens_lang_ts::to_ts_program_input;
use archlens_tsrs::{TsProgram, TsSession};
use archlens_types::graph::Provider;
use archlens_types::snapshot::{Config, EngineSnapshot};
use archlens_types::ts::{ResolutionLimit, TsProgramInput};

use archlens_report_model::records::FlowSide;

// @topic ts-compiler-adapter
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoCompiler {
    NoTsconfig,
    CompilerUnavailable,
}

impl NoCompiler {
    pub fn as_str(self) -> &'static str {
        match self {
            NoCompiler::NoTsconfig => "no-tsconfig",
            NoCompiler::CompilerUnavailable => "compiler-unavailable",
        }
    }
}

// @topic ts-compiler-adapter
/// The compiler session of one side, or why there is none.
#[derive(Clone)]
pub enum ReportQuery<'a> {
    Session(&'a dyn LiveSession),
    NotChecked { reason: NoCompiler, detail: String },
}

/// A program opened on first use.
struct Scope {
    input: TsProgramInput,
    program: OnceCell<Result<TsProgram, String>>,
}

impl Scope {
    fn program(&self) -> &Result<TsProgram, String> {
        self.program
            .get_or_init(|| TsProgram::open(&self.input).map_err(|error| error.to_string()))
    }
}

impl LiveSession for Scope {
    fn with_session(&self, run: &mut dyn FnMut(&mut TsSession<'_>)) -> Result<(), String> {
        match self.program() {
            Ok(program) => {
                program.with_session(|session| run(session));
                Ok(())
            }
            Err(error) => Err(error.clone()),
        }
    }

    fn resolution_limits(&self) -> Vec<ResolutionLimit> {
        match self.program() {
            Ok(program) => program.resolution_limits(),
            Err(_) => Vec::new(),
        }
    }
}

#[derive(Clone, Copy)]
enum State<'a> {
    Session(&'a dyn LiveSession),
    Disabled,
    Uncaptured { tsconfig: &'a str, side: FlowSide },
    InvalidConfig(&'a str),
}

// @topic ts-compiler-adapter
pub struct ReportCompiler<'a> {
    pub files: &'a EngineSnapshot,
    state: State<'a>,
    imports_only: bool,
}

impl<'a> ReportCompiler<'a> {
    pub(crate) fn is_full_session(&self) -> bool {
        matches!(self.state, State::Session(_)) && !self.imports_only
    }

    /// Narrows the TypeScript provider to module import edges and their evidence gaps.
    pub fn imports_only(self) -> Self {
        Self {
            imports_only: true,
            ..self
        }
    }

    /// The side's graph provider; none when TypeScript is disabled.
    pub fn provider(&self) -> Option<Box<dyn Provider + 'a>> {
        match self.state {
            State::Session(session) => {
                let provider = TypeScriptProvider::new(session);
                Some(Box::new(if self.imports_only {
                    provider.imports_only()
                } else {
                    provider
                }))
            }
            State::Disabled => None,
            State::Uncaptured { tsconfig, .. } => Some(Box::new(UnavailableProvider::new(
                "typescript",
                format!("TypeScript files exist but {tsconfig} was not captured"),
            ))),
            State::InvalidConfig(message) => Some(Box::new(UnavailableProvider::new(
                "typescript",
                message.to_string(),
            ))),
        }
    }

    /// Opens the program if this is its first use.
    pub fn query(&self) -> ReportQuery<'a> {
        match self.state {
            State::Session(session) => match session.with_session(&mut |_| {}) {
                Ok(()) => ReportQuery::Session(session),
                Err(message) => ReportQuery::NotChecked {
                    reason: NoCompiler::CompilerUnavailable,
                    detail: format!("TypeScript compiler unavailable: {message}"),
                },
            },
            State::Disabled => ReportQuery::NotChecked {
                reason: NoCompiler::CompilerUnavailable,
                detail: "TypeScript disabled".to_string(),
            },
            State::Uncaptured { tsconfig, side } => ReportQuery::NotChecked {
                reason: NoCompiler::NoTsconfig,
                detail: format!("{tsconfig} was not captured at {}", side.as_str()),
            },
            State::InvalidConfig(message) => ReportQuery::NotChecked {
                reason: NoCompiler::CompilerUnavailable,
                detail: message.to_string(),
            },
        }
    }
}

/// Validates an explicit tsconfig path before resolving it against `snapshot`.
pub(crate) fn checked_tsconfig(
    snapshot: &EngineSnapshot,
    tsconfig: Option<&str>,
) -> Result<(Option<String>, bool), String> {
    if let Some(explicit) = tsconfig {
        assert_path(explicit)?;
    }
    let config = Config {
        tsconfig: tsconfig.map(str::to_string),
        ..Config::default()
    };
    Ok(resolve_snapshot_tsconfig(snapshot, &config))
}

fn program_input(snapshot: &EngineSnapshot, tsconfig: String) -> TsProgramInput {
    let mut input = to_ts_program_input(snapshot, Some(tsconfig), true);
    input.require_valid_config = true;
    input
}

// @topic ts-compiler-adapter
pub fn with_report_compiler<T>(
    snapshot: &EngineSnapshot,
    side: FlowSide,
    tsconfig: Option<&str>,
    include_type_script: Option<bool>,
    run: impl FnOnce(ReportCompiler<'_>) -> T,
) -> T {
    if include_type_script == Some(false) {
        return run(ReportCompiler {
            files: snapshot,
            state: State::Disabled,
            imports_only: false,
        });
    }
    let (resolved, captured) = match checked_tsconfig(snapshot, tsconfig) {
        Ok(found) => found,
        Err(message) => {
            return run(ReportCompiler {
                files: snapshot,
                state: State::InvalidConfig(&message),
                imports_only: false,
            });
        }
    };
    let tsconfig = resolved.unwrap_or_else(|| "tsconfig.json".to_string());
    if !captured {
        return run(ReportCompiler {
            files: snapshot,
            state: State::Uncaptured {
                tsconfig: &tsconfig,
                side,
            },
            imports_only: false,
        });
    }
    let scope = Scope {
        input: program_input(snapshot, tsconfig),
        program: OnceCell::new(),
    };
    run(ReportCompiler {
        files: snapshot,
        state: State::Session(&scope),
        imports_only: false,
    })
}

// @topic ts-compiler-adapter
/// The files the captured project configuration selects; `None` when it cannot be opened.
pub fn configured_files(files: &BTreeMap<String, String>, tsconfig: &str) -> Option<Vec<String>> {
    let is_code = |path: &str| {
        let lower = path.to_ascii_lowercase();
        [".js", ".jsx", ".ts", ".tsx", ".cjs", ".cts", ".mjs", ".mts"]
            .iter()
            .any(|extension| lower.ends_with(extension))
    };
    // Bodies are emptied: only the configuration's file selection is read.
    let captured = files
        .iter()
        .map(|(path, text)| {
            let text = if is_code(path) {
                String::new()
            } else {
                text.clone()
            };
            (path.clone(), text)
        })
        .collect();
    let program = TsProgram::open(&TsProgramInput {
        files: captured,
        tsconfig: Some(tsconfig.to_string()),
        review: true,
        require_valid_config: true,
        ..TsProgramInput::default()
    })
    .ok()?;
    Some(program.configured_files().to_vec())
}

#[cfg(test)]
mod tests {
    use archlens_engine::to_engine_snapshot;
    use archlens_types::Snapshot;

    use super::*;
    use crate::ts_assignability::check_scoped_pairs;
    use crate::ts_assignability::{TsAssignabilityCheck, TsAssignabilityOutcome, TsTypeTarget};
    use crate::ts_receipt::{TsReturnReceiptOutcome, TsReturnReceiptTarget, scoped_return_checker};

    fn snapshot(entries: &[(&str, &str)]) -> EngineSnapshot {
        let snapshot = Snapshot {
            label: "head".to_string(),
            files: entries
                .iter()
                .map(|(path, text)| (path.to_string(), text.to_string()))
                .collect(),
            ..Snapshot::default()
        };
        to_engine_snapshot(&snapshot, &Config::default())
    }

    fn outcomes(
        snapshot: &EngineSnapshot,
        include: Option<bool>,
    ) -> (TsAssignabilityOutcome, TsReturnReceiptOutcome) {
        let target = |name: &str| TsTypeTarget {
            file: "a.ts".to_string(),
            line: 1,
            end_line: 3,
            name: name.to_string(),
        };
        let check = TsAssignabilityCheck {
            key: "k".to_string(),
            source: target("Narrow"),
            target: target("Wide"),
        };
        let call = TsReturnReceiptTarget {
            file: "a.ts".to_string(),
            line: 4,
            column: 11,
            end_line: None,
            end_column: None,
            kind: None,
        };
        with_report_compiler(snapshot, FlowSide::Base, None, include, |compiler| {
            let query = compiler.query();
            (
                check_scoped_pairs(&query, std::slice::from_ref(&check)).remove(0),
                scoped_return_checker(query)(std::slice::from_ref(&call)).remove(0),
            )
        })
    }

    #[test]
    fn ts_checks_answer_from_one_session_and_say_why_there_is_none() {
        let source = "interface Wide { a: number }\ninterface Narrow extends Wide { b: number }\nfunction make(): number { return 1 }\nconst v = make();\n";
        let (pair, receipt) = outcomes(
            &snapshot(&[("tsconfig.json", "{}"), ("a.ts", source)]),
            None,
        );
        assert!(
            matches!(pair, TsAssignabilityOutcome::Assignable { .. }),
            "{pair:?}"
        );
        assert_eq!(
            receipt,
            TsReturnReceiptOutcome::Received {
                return_type: "number".to_string()
            }
        );

        let uncaptured = snapshot(&[("a.ts", source)]);
        for (include, reason, detail) in [
            (
                None,
                "no-tsconfig",
                "tsconfig.json was not captured at base",
            ),
            (Some(false), "compiler-unavailable", "TypeScript disabled"),
        ] {
            let (pair, receipt) = outcomes(&uncaptured, include);
            assert_eq!(
                pair,
                TsAssignabilityOutcome::NotChecked {
                    key: "k".to_string(),
                    reason: reason.to_string(),
                    detail: detail.to_string(),
                }
            );
            assert_eq!(
                receipt,
                TsReturnReceiptOutcome::NotChecked {
                    reason: reason.to_string(),
                    detail: detail.to_string(),
                }
            );
        }
    }
}
