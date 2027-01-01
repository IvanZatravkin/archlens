# TypeScript compiler adapter

Keep `tsrs_*` dependencies here. Return owned facts with UTF-16 offsets and one-based line and column numbers.

`TsProgram::with_session` acquires one checker for its scoped `TsSession`. Keep semantic diagnostics on that session: `TsSession::semantic_diagnostics` reuses the held checker with `get_semantic_diagnostics_with_checker` (`src/program.rs`, `src/session/scope.rs`). A second request to the pool can wait on the checker already held. `Read`, `Ast`, `Symbols`, and `Types` are borrowing views under `src/session/`; `script_context` stays on `TsSession`.

`scripts/check-source-size.cjs` (`scripts/source-size/`) sets the 400 code-line limit; Clippy bodies stay at 120 lines. The only size exception is R102, the ordered TS7 data array in `src/ts7_libs/files.rs`.
