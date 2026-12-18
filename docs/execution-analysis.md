# Execution-aware review (0.5)

## What the instrument answers

For a selected callable: **where can this captured source be invoked, through which source path, and what local argument expression is supplied?** For a captured channel: **who sends, which endpoint receives, and what data movement is requested?** The analysis never executes the target project.

The compact execution strip is part of Function & call sites. It does not replace the signature delta or paired normal-flow diagram. One activation opens context paths in the existing inspection pane. Closing restores the same graph, selection and scroll. An unchanged callable can acquire or lose contexts independently of its body diff. Main, worker creation and asynchronous messages have separate representations. The new views do not require a Before/After selector; exact revision source remains inspectable.

## Entry configuration

A call graph alone cannot identify the application's runtime entry. A module imported by several runtimes is not owned by one thread. ArchLens uses captured HTML module-script tags or explicit **trusted** configuration:

```json
{
    "execution": {
        "entries": [
            { "file": "src/browser.ts", "kind": "browser-main", "mode": "interactive" },
            { "file": "tools/batch.ts", "kind": "node-main", "mode": "batch" }
        ],
        "discoverHtml": true,
        "maxContexts": 96,
        "maxPasses": 48
    }
}
```

Run `node dist/cli/review.js --repo /path/to/project --base main --head HEAD --merge-base --config trusted-config.json --out ./reviews/current`. File paths are repository-relative. Config is not evaluated as JavaScript. Use a stable mode name to distinguish independent applications. An optional `symbol` names a qualified callable entry, which is an explicit invocation assumption; the UI marks this as configured evidence. Configuration applies to both revisions, so entries renamed between snapshots may need both paths; unavailable entries are reported, not ignored.

HTML discovery is a bounded inert scan of external module-script tags, not a browser/build emulator. It skips comments, inert template/noscript bodies and raw text contexts. Inline scripts, dynamic script insertion, framework server routing, HTML base-tag behavior and bundler-generated entries are not reconstructed. Root paths should be configured when source is ambiguous. A bare browser worker URL is resolved only when a captured HTML document provides its base. A Node cwd-relative filename is not guessed. Prefer the standard `new URL('./worker.ts', import.meta.url)` source form.

## Supported starting points

| Mechanism                       | Evidence captured                                                                                                                              | Limit                                                                                                                               |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Browser Worker and SharedWorker | Literal module-relative URLs, worker entry, source construction, ports/connect handlers                                                        | Contexts are construction-site families, not individual running threads or an origin-wide SharedWorker census                       |
| Node worker_threads             | Named/namespace imported Worker, parentPort, MessageChannel, workerData and transferList                                                       | Not a worker-pool framework adapter; CommonJS require-based APIs and same-file isMainThread guards are not fully modeled            |
| Local code                      | Source-resolved calls/construction/getters, object fields, factory return values, injected function values, static and instance initialization | Bounded context-level value approximation, not call-string-sensitive points-to/virtual-dispatch proof                               |
| Messaging                       | Known worker handles and MessagePorts; onmessage, addEventListener('message'), Node on/once; endpoint matching                                 | Message discriminator strings alone never establish a route; unknown endpoints stay gaps                                            |
| Data movement                   | Structured-clone request, explicit transfer request, observed SharedArrayBuffer reference                                                      | Does not prove successful send, ownership/detachment, cross-origin isolation, payload size, race freedom or every transferable kind |
| Callbacks                       | Direct source invocation; standard global timer/animation/microtask/event registrations; explicit import-bound contracts                       | Registration records possible handler execution, not event occurrence, observed timing or frequency                                 |
| Wait/lifetime                   | Await, worker terminate, known port close and scheduling operations                                                                            | Add/remove source sites are prompts, not proofs of races/leaks or completeness of cleanup                                           |

Port endpoints can be transferred to different workers, including Node workerData. Direct data traffic then appears between those workers rather than through the worker that created the channel. Ordinary cloned objects get distinct receiver-side abstract identities. Names such as `replica` and `state` do not classify authority or invent remote calls. Local arguments are source expressions, not proven ownership facts.

## Optional callback contracts

A framework whose external implementation is not captured can leave callback bodies without placement. A contract can state which import invokes a callback in the current context:

```json
{
    "execution": {
        "entries": [{ "file": "src/main.ts", "kind": "browser-main", "mode": "app" }],
        "callbacks": [
            {
                "module": "my-scheduler",
                "export": "subscribe",
                "argument": 0,
                "trigger": "scheduler notification (configured)"
            }
        ]
    }
}
```

This is a **configured premise**, visibly marked in the evidence path. It is not a general adapter for RPC, state replication or ownership. It must not be used to assert that an API invokes callbacks in the same context when it actually serializes/executes remotely. The matcher uses import origin/export, not any method with the same name. Do not trust a target PR to silently modify the reviewer's configuration.

Set `execution.callbackPresets: ["react"]` to opt into callback reachability for React's `useEffect`, `useLayoutEffect`, `useCallback`, and `useMemo`, plus handlers on intrinsic JSX DOM props named `on*`. JSX component render relations are collected separately. These are possible source paths, not proof that a hook or event ran.

## Algorithm and boundaries

The execution `engineExtension` collects from the same captured TypeScript project and declaration associations as the `arch-engine` provider's source-tree evidence. It registers module initializers, callable bodies and separate callback/instance initialization procedures without opening another compiler project or re-discovering symbols. Reachability and abstract values propagate to a fixed point over runtime-context/procedure pairs. Imports initialize captured modules but do not invoke every exported body. Calls and supported callback registrations introduce reachability. Messages connect matching endpoint peers and deliver abstract cloned/transfer payloads to registered handlers. These are possible source relations, not observed causality. Only serializable execution facts leave collection.

The analysis is bounded by configured context/pass limits and snapshot size limits. `converged: true` only means the implemented abstraction stopped changing; `complete` is always false. It is not a sound or complete analysis of arbitrary JavaScript. Limited normal-flow pruning handles unconditional local exits and literal conditions; alias reassignment, path feasibility, dynamic imports, arbitrary property dispatch, exceptions, complex spread/rest binding, framework schedulers, worker loaders, worker pools and build-time transforms remain limited. Known unsupported sites have source-linked gaps, but the gap list itself is not a completeness certificate. Same-site multiple invocations/instances may be merged; do not interpret counts as actual thread counts or exact port-instance counts.

Snapshot facts are separate. UI context membership is compared across revisions, while a source path never alternates base/head edges. Equal paths display once with explicitly after-revision evidence. Changed paths display both. Git rename correspondence canonicalizes callable identities, preserving head source locations. Worker entry/factory moves can change construction-family identity and appear as added/removed contexts; that is not automatically labeled a physical migration.

## API and integration

- `src/execution/model.ts`: versioned serializable facts, gaps, configuration.
- `src/execution/extract.ts`: source-evidenced execution extension and standard-API extraction/propagation over the shared project.
- `src/execution/extension.ts`: `engineExtension` registration of raw execution facts and navigable entities/links via `arch-engine`.
- `src/execution/html.ts`: inert module-entry discovery.
- `src/execution/queries.ts`: memberships, single-revision evidence paths, runtime deltas.
- `src/execution/identity.ts`: alignment to existing Git-renamed review symbols.
- `src/review-viewer/execution.ts`: compact context strip and progressive evidence/route inspection.
- `src/review/build.ts`: computes base/head execution snapshots alongside existing decision analysis.

The additive `execution` field of review schema 3 has its own schemaVersion 1. Consumers should tolerate absent execution data in older reports. JSON retains all emitted facts; UI disclosure limits do not change the inventory. Custom extension work belongs behind source-evidenced analyzer contracts, not project-name checks in rendering.

## Deferred requirements from the prior design

Automatic authoritative-versus-replica ownership, arbitrary request/reply correlation, full exception-aware control flow, generic framework state/message routers, multi-commit history, runtime trace ingestion and observed performance/frequency are **not implemented**. a sample game project's complete worker-core/custom Channel graph is not validated by the three synthetic demonstrations. No automatic game-specific topology or ownership labels are shipped.

## Primary semantics references

- HTML workers: https://html.spec.whatwg.org/multipage/workers.html
- HTML web messaging/ports: https://html.spec.whatwg.org/multipage/web-messaging.html
- Structured cloning/transfers: https://html.spec.whatwg.org/multipage/structured-data.html
- Node worker_threads: https://nodejs.org/api/worker_threads.html

These define APIs and boundaries; they are not evidence that the implementation handles every legal program.
