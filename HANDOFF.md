# Handoff — 2026-12-04

## State
- Image `9b69573fe2c0` and broker restart at #227 (decisions.md out of git), 2026-12-04. Satellites did not restart: `old` runs older code.
- Skill changes wait for `setup --no-host --no-login`. Never run live: Flows v1, test loop 1, Leaner sessions A, C, Factory 1–4.
- Pending: plain `setup` (host status lines), `host-tests allow gitgiant/hauptling`; egress restarts stay 0.

## Unverified (see "Unverified live:" in `PRD.md`)
- Browser, layout: Dashboard layout, phone UI (#223–#225, only headless shots), Host info (+ debug), Start progress, favicon.
- Browser, controls: Queue priority, dashboard update, Unstick, gate/automerge, host gate chip, Usage refresh (timer, pre-wait, account match), Sign in/out, vendor disable.
- Browser, other: Several hosts part 3, Delegators on the dashboard, Typing feels instant, Web terminal size, Scrollback, Parking screen, Local worker stats.
- Real TUIs/Docker: Parking, Paused workers give way, Starts never stay stuck, Standing checks, No stuck agents, lifecycle controls.
- Real TUIs: vendor autonomy and agy Claude models (no such agy worker run), Slots per vendor, `--effort`, Codex `mcp_servers={}`, API keys.
- Real jobs: Tests scale with the host, test restart adoption, Watchdog, GPU `pause --now`/VRAM wait, Host tests in the gate.
- Real setup: Several hosts, Claude CLI mod (band not shown 2026-12-03 though installed and broker fine; next: `claude --debug`), Brought back after its report, CodeGraph use (nullpunkt).
- Real events: Token economy stage 3 (`[headroom]`), `spent:` line, `wait --until-event`, Busy is not down, quiet events.

## Open
- nullpunkt: unpushed `b9a0f6e8` in `.worktrees/claude_opus-5-5_d72c0`. Discard main's `.mcp.json`, `.codex/hooks.json` edits, then sync (restarts the game).
- Unknown: can Codex/agy drop a repo's MCP servers; agy's bare config, `context_pct`, API key vs OAuth.

- Rebaser start can fail: `could not lock config file …/work/<id>/.git/config: No such file`; implementer then idles in gate:tests until mailed.

- `old` keeps a misparsed codex quota row (reset 2026-12-04 13:22 UTC); its queued codex task waits till then. Hub has a manual 0% codex `quota` row in slot_usage (harmless).

## This machine
- Only `hl-w1` holds sign-ins (Claude: 3; `signins claude 1` shares it). Console key spend includes another key's.
- Stale tmux sessions `login-hl-w2-agy`, `login-hl-w3-agy` (`-L hauptling`).
- `.wslconfig` `memory=10GB` waits for `wsl --shutdown` (stops all).
- Tailscale serve: `https://old.tailff0f31.ts.net/`. GPU jobs wait for 6144 MiB.
- Host has `codegraph` (telemetry on unless `CODEGRAPH_TELEMETRY=0`), `uv`, `graphify`; hooks resync `.codegraph-wsl/`.
