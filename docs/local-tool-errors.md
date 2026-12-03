# Local worker tool errors (2026-12-03 overnight run)

Status: **fixed in the image, not yet verified live.** The host tallied all 24 local transcripts of the 2026-12-03 overnight run: 205 errors in about 2200 shell, search and find calls. The table gives each cause and what changed. This container cannot read the transcripts; the counts come from the host.

## Per-tool counts (now recorded)

`agent_metrics.tools` is JSON `{kind: {calls, errors}}`, per tool kind (`shell`, `read`, `edit`, `search`, `mcp`, …), for every measured agent. Rows measured before this change hold `{kind: calls}`; `toolCounts()` in `src/improve.mjs` reads both. `tool_errors` stays the total.

## What the host should run

1. Confirm the failing shell calls of the last 2 days' local workers:
   against the hauptling database: `SELECT agent, tool_calls, tool_errors, tools FROM agent_metrics WHERE vendor = 'local' AND ended_at >= datetime('now', '-2 days') AND tool_errors > 0`
   (Rows measured before this change have no per-tool errors; they count as unknown, not zero.)
2. For each listed agent, open its transcript (`hauptling improve show <agent>`) and list the failed shell calls: the command line and the first line of its output.
3. Group them by cause (missing binary, wrong path, sandbox or permission denial, non-zero test exit, timeout, edit that did not apply) and fill the table below.

## Failure table

| Command or tool | Failures | Cause | Fix or prompt change |
|---|---|---|---|
| `grep` (76 of 76), `find` (5 of 5) | 81 | `ripgrep (rg) / fd is not available and could not be downloaded` | Image installs `ripgrep` and `fd-find`, linked as `fd` (`docker/worker.Dockerfile`). |
| bash, any command (33) | 33 | Node's `[UNDICI-EHPA] Warning: EnvHttpProxyAgent is experimental` printed first, before the real output | Image sets `NODE_OPTIONS=--disable-warning=UNDICI-EHPA`. Only that warning is silenced. |
| bash `git rebase --continue` / `commit` (3) | 3 | `cannot run editor` | Image sets `GIT_EDITOR=true`. |
| bash `git push` / `git fetch` (6) | 6 | `could not read Username for https` (no credentials in the clone) | Pi prompt (`src/pi/APPEND_SYSTEM.md`): never push or fetch; the broker pushes. |
| bash, exit 1 with no output (42) | 0 | Not a failure: `grep` found no match | Not counted: a shell call with `(no output)` and exit 1 is `error: false` (`parsePi` in `src/improve.mjs`). Counts drop accordingly. |
| bash timeouts (10), edit mismatches (about 8) | 18 | Timeouts; edits that did not apply | Left as they are. |

## What changed

- `docker/worker.Dockerfile`: `ripgrep fd-find` installed, `fd` linked to `fdfind`; `GIT_EDITOR=true` and `NODE_OPTIONS=--disable-warning=UNDICI-EHPA` set.
- `src/pi/APPEND_SYSTEM.md`: the worker is told never to push or fetch.
- `src/improve.mjs` `parsePi`: a shell result `(no output)` with exit 1 is not an error.
- Tests: `test/worker-tool-errors.test.mjs`.

## To verify live

- After `hauptling image` and `hauptling broker restart`: in a local worker, `which rg fd` and a `grep` call succeed; pi uses them (no download attempt).
- Node's own warnings still show when a command has one of its own.
- Next run: the table's failure counts drop to the timeouts and edit mismatches.
