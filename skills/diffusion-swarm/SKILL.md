---
name: diffusion-swarm
description: Coordinate multi-agent diffusion-swarm write passes with path-disjoint packets, single-steward integration, cross-family evaluation, concurrency pacing, and ITERATIONS/LEDGER receipts.
---

# Diffusion swarm workflow

Plan related features in one swarm so the coordinator can design their interfaces together. For the next swarm, try the platform's dedicated swarm workflow for cross-model review and lower-cost writing. Report setup problems to the platform team. This is a trial (26 Dec 2026).

Split the approved design into disjoint write lanes. Writers work concurrently without Git or builds. One steward per repository integrates and pushes the batch, then runs the fast checks once on that head. Cross-family evaluators inspect the integrated result. Collect failures for a single repair pass. Reserve expensive suites for release testing on staging.

## 1. Roles

- **Coordinator:** Owns the shared design, interface contracts, and packet slicing. Ensures `owned_paths` across every active packet in a pass are strictly disjoint, sets observable contracts and specimens, enforces seat pacing, and routes verification failures into the next pass manifest. Never edits code inside a write wave or bypasses cross-family review.
- **Parallel writers:** Edit only their packet's `owned_paths` inside an assigned worktree or lane directory. Run at most one cheap own-shell check scoped to `owned_paths` (syntax parse, formatter/linter where executable, JSON/YAML/conflict-marker check; never run `oxfmt` on Markdown, license, patch, or Python files). Perform **zero** `git` commands, **zero** builds, **zero** queued or full test suites, and **zero** edits to shared barrels, lockfiles, or generated outputs. Emit a valid JSON receipt and conclude with literal `then submit`.
- **Single steward per repository:** Sole owner of `git` operations, dependency manifests, lockfiles, shared barrel files, and generated outputs (`dist/`, bundled artifacts, third-party notices). Integrates accepted packet writes cleanly, commits and **pushes** to the remote branch **before** starting **one** fast check per integrated batch on that exact pushed SHA, and turns every reported failure into the next pass's repair packets.
- **Cross-family evaluators:** Read-only auditors launched from a **different model family** than the writers whose packets they inspect. Verify changed interfaces, source-boundary/fail-closed invariants, and test or oracle disclosures against the integrated head rather than trusting writer self-checks.

## 2. Packet template

Every writer brief uses a self-contained packet specification:

```text
PACKET: <PASS>-<ID>
WORKTREE: <assigned-worktree-path> (branch <branch>, base <base-sha>)
OWNED PATHS (create/edit ONLY these):
- <repo-relative-path-1>
- <repo-relative-path-2>

INTERFACES (read-only contracts & neighboring boundaries):
- <types, signatures, or upstream packet contracts this packet builds against>

OBSERVABLE CONTRACT:
- <concrete behavior, edge cases, and fail-closed conditions to satisfy>

RULES:
- Zero git commands, zero builds, zero queued checks.
- Write valid JSON receipt (via JSON.stringify) to <receipt-path>:
  { packet, repo, base_commit, owned_paths, file_sha256s, own_shell_check: { cmd, exit_code }, test_oracle_edits }

SINGLE OWN-SHELL CHECK:
<one cheap command scoped strictly to owned_paths>

then submit
```

Receipt requirements:
- Construct JSON programmatically (for example `node -e` with `JSON.stringify`) so shell quoting never corrupts strings.
- Compute `file_sha256s` after the final edit to every file in `owned_paths`.
- Record any modified test or oracle in `test_oracle_edits` (`[]` when none; otherwise `{ path, reason, retained_detector }`). Never weaken a gate silently.

## 3. Concurrency pacing

- Count **all** live non-terminal seats against the pass concurrency cap:
  `running + turn_stopped + starting <= cap`
- Never exclude `turn_stopped` or post-receipt seats awaiting final submission from the active total; doing so causes refill bursts above the host or provider limit.
- Terminate or close each seat immediately on submission (`completed`) before dispatching the replacement packet from the queue.
- Reassign a stalled seat only after revoking its lease so late writes cannot collide with the replacement lane.

## 4. Cross-family seat mix

- Pin `provider` and `model` explicitly on every writer and evaluator launch; never rely on role-only defaults when a role resolves to the writer's model family.
- Separate model families by role:
  - **Writers:** fast/high-throughput coding family for single- or bounded-file packets; reserve higher-reasoning seats for multi-file composition or complex state repairs.
  - **Evaluators:** cross-family relative to the writers under review (for example, evaluate Family A writers with a Family B evaluator, and evaluate Family B writers or steward compositions with a Family A evaluator).
- Keep skills, packet templates, and committed docs generic: no local machine paths, private user handles, personal names, or internal project codenames.

## 5. Pass receipts (`ITERATIONS.md` and `LEDGER.md`)

Record structured evidence for every pass without leaving process chatter in production code:

- **`LEDGER.md`:** Base and integrated head SHAs, tree IDs, dependency and lockfile modes, complete packet-to-path ownership table (verifying zero overlaps), packed artifact SHA-256 digests, and exact steward check command, run ID, pushed SHA, and exit code.
- **`ITERATIONS.md`:**
  - Wave sizing, active seat counts, wall-clock and agent-time timings, and packet receipt summary.
  - **Per-pass tool and query feedback:** one line per consequential architecture query or static-analysis check run during the pass, naming which packet or boundary decision it changed—or the smallest missed case and reported analysis limit. Convert reproducible tooling gaps into regression tests and repeatable techniques into worked skill examples.
  - **Ruling-contract tests in every gate:** verify that every pass gate runs explicit regression tests for active design rulings and boundary invariants (such as fail-closed handling of missing inputs, source boundaries, and exact edge/occurrence sets rather than bare counts), with every test or oracle edit disclosed.
  - **Merge-base drift check:** before freeze or export, run a single merge-base-pinned `archlens-review` + link-change check (see `skills/archlens-report/SKILL.md`, "Merge-base drift check") to flag unplanned cross-packet edges or runtime cycles.
