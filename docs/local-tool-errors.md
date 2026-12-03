# Local worker tool errors (2026-12-03 overnight run)

Status: **not analysed yet.** This container cannot read the local (pi) worker transcripts: no session files are on disk here, and the only transcript fixture (`test/fixtures/transcripts/pi-session.jsonl`) has no failed calls. The report below is a template until the host fills it in.

## Per-tool counts (now recorded)

`agent_metrics.tools` is JSON `{kind: {calls, errors}}`, per tool kind (`shell`, `read`, `edit`, `search`, `mcp`, …), for every measured agent. Rows measured before this change hold `{kind: calls}`; `toolCounts()` in `src/improve.mjs` reads both. `tool_errors` stays the total.

## What the host should run

1. Confirm the failing shell calls of the last 2 days' local workers:
   against the hauptling database: `SELECT agent, tool_calls, tool_errors, tools FROM agent_metrics WHERE vendor = 'local' AND ended_at >= datetime('now', '-2 days') AND tool_errors > 0`
   (Rows measured before this change have no per-tool errors; they count as unknown, not zero.)
2. For each listed agent, open its transcript (`hauptling improve show <agent>`) and list the failed shell calls: the command line and the first line of its output.
3. Group them by cause (missing binary, wrong path, sandbox or permission denial, non-zero test exit, timeout, edit that did not apply) and fill the table below.

## Failure table (to fill)

| Command or tool | Failures | Cause | Fix or prompt change |
|---|---|---|---|
| _to fill from the host run_ | | | |
