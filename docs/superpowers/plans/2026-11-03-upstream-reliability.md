# Upstream reliability implementation plan

> Execute the six tasks sequentially with subagent-driven-development. The user has approved the scope, local merge and commit. No repeated design approval is needed.

**Spec:** `docs/superpowers/specs/2026-11-03-upstream-reliability.md`
**Goal:** Bring six verified reliability fixes into My Agent without upgrading its OMP base.
**Architecture:** Adapt small upstream changes to current shared packages; retain product wrappers and authorization. Worktree: `/Users/ly/Desktop/my_agent/.worktrees/upstream-reliability-20261103`. Base: `08e90726d8`.
**Rollback:** Ordinary revert of the new local commits. Never discard existing work or rewrite published history.

## Global Constraints

- Keep OMP 18.10.3, Bun 1.3.14 and all dependency/lockfile versions unchanged.
- No `.env.local` reads, secret output, paid API calls, push, release or GUI changes. Run Bun with `--no-env-file`.
- Preserve product permissions, sandbox hooks, temporary grants, BOM/CRLF handling, approval hashes, journal/undo and active-task new/resume restrictions.
- Follow repository AGENTS.md. No `any`, `ReturnType`, dynamic imports or `mock.module`. Use real behavior assertions with narrow restored spies where necessary.
- TDD: add behavioral regressions, observe the intended failure, make the smallest fix, rerun relevant checks. Use package checks, never `tsc`.
- Implementers do not spawn subagents. Work sequentially; do not commit another task's files. Include per-package Unreleased changelog entries with verified upstream links/credit.
- Full product and integrated package checks are controller-owned after all tasks. Record every failure and untested boundary, including failures outside the changed code.

## Integration gate (controller-owned)

- [x] Check final diff for scope, secrets and dependency/version drift.
- [x] Run changed package checks, affected aggregate regression suites, complete workflow-agent test/check and available Mac sandbox/TUI acceptance without API credentials.
- [x] Independent whole-branch review; resolve actionable findings and rerun affected checks.
- [x] Update HANDOFF with concise changes/test evidence. Merge locally to main, verify final state and commit. Do not push.

### Task 1: Reject incomplete compaction output

Files: `packages/agent/src/compaction/{compaction,branch-summarization,utils}.ts`, relevant agent compaction tests and changelog.
Sources: upstream bare repo `/private/tmp/my-agent-omp-upstream-20261103.git`; commits `bc8a9b2dddd29496507e6601948cef302d501d4c` (PR #17499), `00c4108650284ecb7982e87a6da94d7846be980f` follow-up. Inspect source; do not cherry-pick broad aggregate commits.

- [x] Add regressions for `stopReason: "length"` on full summary, handoff, branch and turn-prefix paths. Existing complete full summary must survive optional short-summary failure. Test using existing injected completion seams; no live calls.
- [x] Reject incomplete primary output using a shared helper if appropriate: `incompleteOutputError(prefix)` returns `${prefix}: model output ended incomplete (stopReason: length)`.
- [x] Keep error/cancellation semantics and prior short-summary isolation intact.
- [x] Run affected compaction tests and agent checks. Self-review and commit.

### Task 2: Reject column-truncated read projections on write

Files: `packages/coding-agent/src/tools/write.ts`, shared `packages/tui/src/tools/output-meta.ts` if needed, focused read/write tests, product file/journal regression, changelogs.
Sources: `7dc946c9de900d7ad033d2bea11dc04258d6b3a3`, `25b4ab16460b80b67adb0a72629a0e2815a3d3e7`, `890cb73f46ef7698f0247fc1c2911cd7afb64687`; inspect final upstream parser for precise notice grammar.

- [x] Reproduce corruption using actual ReadTool output for a 769-character line and column cap 768; the rendered numbered projection can be longer than the source.
- [x] Share accurate notice recognition, distinguish ordinary lookalike text, and reject lossy projections regardless of length. Keep existing line/byte truncation behavior.
- [x] Verify rejected write leaves original bytes intact and product permissions/journal semantics remain correct, including existing BOM/CRLF tests.
- [x] Run read-projection/output-meta and relevant product file tests/checks. Self-review and commit.

### Task 3: Cancel pending MCP transport creation

Files: `packages/coding-agent/src/mcp/client.ts`, `src/mcp/transports/stdio.ts`, MCP transport/client tests, relevant product MCP lifecycle tests, changelog.
Sources: `1b95b2da1362d813845cd1ce4397931c0b36aa97` (PR #17512), `fd2c894f51941c54dd2fc355677b94442468a329` follow-up.

- [x] Test caller abort and timeout during asynchronous spawn resolution: no late child and no initialized callback after cancellation. Test close is single-flight and normal connect remains usable.
- [x] Own an AbortController, combine with caller signal, pass through pending resolution/transport/handshake, abort on failure and close allocated transport once.
- [x] Preserve local custom `stdio?: StdioTransportOptions`, environment/sandbox hooks, process cleanup and no replay after dispatch. Adapt current APIs rather than replacing with upstream wholesale.
- [x] Run focused MCP tests and product MCP lifecycle tests. Self-review and commit.

### Task 4: Restore input rejected before dispatch

Files: `packages/coding-agent/src/session/agent-session.ts`, existing session prompt/retry tests, product input test if needed, changelog.
Source: `d76367ee130c1e1848db759cd57fa2d18cda1a48` (issue #17828).

- [x] Add behavioral coverage for missing model and missing API key: existing promptDropped receives original typed text/images exactly once; no dispatched request.
- [x] Use a specific preflight rejection error to restore through existing catch logic alongside policy-change rejection. Successful dispatch must not restore input.
- [x] Do not import newer native continuation/resume APIs absent from this base or enable discovery; preserve product BoundRegistry and input controller.
- [x] Run focused session/input tests. Self-review and commit.

### Task 5: Hold result delivery during manual compaction

Files: `packages/coding-agent/src/session/{agent-session,session-maintenance}.ts`, `test/agent-session-compaction-cancellation.test.ts` and related tests, changelog.
Source: `9551c060ed9b645572b8efb8a54e8cec7561a9df` (issue #17599).

- [x] Reproduce async result flush during manual compaction; assert request context and persisted receipt after replacement, exactly once.
- [x] Expose the current manual-compaction cleanup as a context-replacement wait, completing after persistence reconnect. This base has no newer upstream idle-cleanup barrier: preserve its existing active-job deferral rather than importing new idle scheduling. Cover idle async flush, turn-triggering custom message and IRC wake where present.
- [x] Preserve cancellation/session-generation checks so stale results never enter resumed/new sessions or replay after cancel. Same-session cancellation retains already-received IRC context through the existing non-triggering event/persistence path, without an old autonomous wake; a new session drops old-generation delivery. Keep product active-job guards.
- [x] Run compaction cancellation and affected async delivery tests. Self-review and commit.

### Task 6: Count computer sleep toward quota reset waits

Files: `packages/utils/src/async.ts`, `packages/coding-agent/src/session/turn-recovery.ts`, async and quota/retry tests, changelogs.
Sources: `f9d4e5f676a15e11a289baa12794199211a4fcfd`, `fde9963` follow-up.

- [x] Add deterministic wall-clock jump tests and integration coverage for usage-limit cooldown/cancel; preserve ordinary retry behavior.
- [x] Add/export `sleepUntil(deadlineMs, signal?)` using bounded scheduler waits (at most 1,000 ms) and `Date.now()` rechecks. Respect already-aborted signals.
- [x] Capture usage-limit deadline before emitting auto_retry_start. Use wall-clock sleep only for UsageLimit; ordinary retry retains sleepLong.
- [x] Use narrow restored clock/scheduler spies safe in the full suite. Run utility and quota/retry tests. Self-review and commit.

Completed 2026-11-05: source at 3b5ee4b815 locally merged to main; worktree product 499 pass /16 skip, main with Mac sandbox/TUI enabled 507 pass /8 skip, both zero failures. Final documentation commit and workspace cleanup complete this authorized local integration; no push. See docs/verification/upstream-reliability-2026-11-04.md for results, two adaptations and timing limitations.
