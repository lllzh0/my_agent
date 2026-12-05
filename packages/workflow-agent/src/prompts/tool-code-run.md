Run a JavaScript async function body to gather related workspace evidence. Combine dependent searches, reads, and local filtering in one script. Use direct tools for isolated calls. Return compact facts with paths and line numbers, plus any missing evidence. `emit(value)` preserves partial results.

`tool` exposes the selected read-only APIs. Relative paths passed to tools resolve from the workspace. Search results have `matches` with paths relative to the search directory.

- `await tool.find({path?, glob?, pattern?, limit?, offset?})` matches files. Discover directories by finding a file inside them, for example `template-*/package.json`.
- `await tool.grep({pattern, path?, glob?, literal?, ignoreCase?, limit?, offset?})` returns match `path`, `lineNumber` and `line`. Use `literal: true` for exact text.
- `await tool.read({path, offset?, limit?})` returns one-based lines of an ordinary UTF-8 file (up to 4 MiB).

Up to 16 calls and 15 seconds. A maximum of three calls run at once; excess calls wait. Only the exposed workspace APIs are available.
