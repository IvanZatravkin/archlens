# Privacy, safety and threat model

## Implemented controls

The analysis runtime makes no model/service calls, loads no target plugins and does not execute target code. Git reads immutable objects without checkout. Hooks, fsmonitor, external diff/textconv, replacement objects, lazy fetch and protocol transport are disabled for those subprocesses. Missing partial-clone objects must be fetched explicitly by the user beforehand. Symlinks and submodules are not followed.

CompilerHost target reads are confined to the captured virtual snapshot. TypeScript's pinned standard library is the exception. The analyzer does not use the target's installed dependencies. Source/config budgets bound input sizes; layout runs in a terminable worker and fails rather than substituting misleading output.

The standalone report has no remote script/font/image assets. CSP sets `connect-src 'none'`, hashes the trusted viewer script, and blocks forms, objects and base URL changes. Source/metadata is inserted as text; embedded JSON escapes HTML parser delimiters. Tests exercise `</script>` and hostile HTML payloads.

Review import has a size limit, a comparison-fingerprint check and field filtering. Notes are browser-local and exported only through an explicit click. Agent packets are local files; the tool does not send them to an agent/API. A browser storage error is surfaced and export remains available.

The optional preview binds only to 127.0.0.1, validates Host, rejects non-GET/HEAD methods and serves an exact route allowlist. It is not a general-purpose file server or remote review platform.

## Not guaranteed

This is not a security audit or an OS sandbox. Use a trusted Git executable and repository metadata; Git can have behavior outside the narrow configuration controlled here. Source inputs can stress a compiler's CPU/memory even without executing JavaScript. Budgets do not prove resistance to all denial-of-service inputs. A worker timeout protects layout, not the entire TypeScript analysis. For hostile inputs, add OS-level network/process/filesystem/resource isolation.

The shipped archive includes third-party code (TypeScript, ELK and types). License/provenance are documented, not an independent dependency audit. Browser tests observed no outbound requests, but do not prove absence of every possible future network path.

HTML/JSON/Markdown reports and exports contain private source, signatures, literal types and paths. No secret-redaction guarantee is made. `--no-source` is not anonymization. Do not publish them or pass them to a third-party model without a separate decision. Review notes in localStorage are not encrypted and may be cleared by the browser.

The test environment's managed Chromium blocks file/http navigation. Actual HTML was executed using Playwright `set_content`, with its CSP active. Real downloads and note round-trips were tested. File-origin localStorage persistence and other browser engines were not tested. The storage-unavailable fallback was tested instead; use explicit exports for durable decisions.

## Git references

Git documents the protocol allowlist and lazy-fetch restrictions:
- https://git-scm.com/docs/git/2.43.1.html (GIT_ALLOW_PROTOCOL)
- https://git-scm.com/docs/git-upload-pack/2.43.4 (GIT_NO_LAZY_FETCH and untrusted repository warning)
