# Approved upstream reliability backports

The user approved six groups of OMP fixes, with local integration and a commit after successful tests. Keep the existing 18.10.3 base and dependency versions. No GUI work, push, release, paid API request, or credential-file inspection is included.

## Behavior contracts

1. A summary, branch summary, turn-prefix summary or handoff stopped by the model output limit must not replace complete conversation history. A failed optional short summary must not discard a complete full summary.
2. A numbered read projection containing a genuine column-truncation notice must never overwrite the source, even when display prefixes make the projection longer than the file. Ordinary file text resembling a notice must remain writable. Existing BOM/CRLF handling, approvals and journal semantics must remain intact.
3. Cancelling or timing out MCP connection creation must cancel pending transport resolution. A late child process must not spawn, transport close must be single-flight, and custom stdio sandbox/environment hooks must remain effective. Dispatched MCP tool calls must not be replayed.
4. User input rejected before dispatch because no model or credential is available must be restored through the existing prompt-dropped mechanism exactly once, including images. Do not restore input after successful dispatch or enable implicit model discovery.
5. Async task results and turn-triggering messages must wait for manual compaction/history replacement and persistence reconnection. Deliver each result once into the correct conversation and never replay stale results after cancellation or session changes.
6. Usage-limit reset waits must use a wall-clock deadline, so computer sleep counts toward the wait. Ordinary retries retain their existing timing; cancellation stays prompt and long waits do not overflow timers.

## Acceptance

Use failing regression tests before production changes. Run focused regression suites and checks for changed packages, product regression tests, and the existing no-credential Mac sandbox/TUI acceptance where available. Review each task and the final integrated diff. Preserve existing permissions, temporary grants, undo/journal behavior and new/resume protections. Record unsupported host boundaries explicitly. Merge locally and commit only intentional files; do not push.
