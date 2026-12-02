# Handoff — 2026-12-01

## State
- `main` pushed; image `b53ca09487dc` built, broker restarted after it; #70, #72 merged later (restart unconfirmed). Satellites not.
- On `main`, not live (needs image + broker restart): Flows v1, test loop stage 1, Leaner long sessions A, C.
- Pending: `hauptling setup --no-host --no-login` (egress, skill, mod; egress restarts stay 0), plain `setup` (host status lines), `host-tests allow gitgiant/hauptling`.
- Next: Software Factory part 1, review (PRD). Gemini's zip is on local `gemini-zip`: never merge.

## Unverified (see "Unverified live:" in `PRD.md`)
- Browser, layout: Dashboard layout, Host info (+ debug), Header tidy-up, Start progress, favicon.
- Browser, controls: Queue priority, Update from the dashboard, Unstick, gate/automerge, host gate chip, Usage refresh, Sign in/out, Disabling a vendor.
- Browser, other: Several hosts part 3, Delegators on the dashboard, Typing feels instant, Web terminal size, Scrollback, Parking screen.
- Real TUIs/Docker: Parking, Paused workers give way, Starts never stay stuck, Standing checks, No stuck agents, lifecycle controls.
- Real TUIs: vendor autonomy and agy Claude models (no such agy worker run), Slots per vendor, `--effort`, Codex `mcp_servers={}`, API keys.
- Real jobs: Tests scale with the host, test restart adoption, Watchdog, GPU `pause --now`/VRAM wait, Host tests in the gate.
- Real setup: Several hosts, Claude CLI mod, Brought back after its report, CodeGraph use (nullpunkt).
- Real events: Token economy stage 3 (`[headroom]`), `spent:` line, `wait --until-event`, Busy is not down, quiet events.

## Open
- Placement ignores satellite usage.
- nullpunkt: unpushed `b9a0f6e8` in `.worktrees/claude_opus-5-5_d72c0`. Discard main's `.mcp.json`, `.codex/hooks.json` edits, then sync (restarts the game).
- Unknown: can Codex/agy drop a repo's MCP servers; agy's bare config, `context_pct`, API key vs OAuth.
- Codex prices in `models.json` are `null` (cost "unknown").

## This machine
- Only `hl-w1` holds sign-ins (Claude set to 3; `hauptling signins claude 1` shares it). Console key spend includes another key's.
- Stale tmux sessions `login-hl-w2-agy`, `login-hl-w3-agy` (`-L hauptling`).
- `.wslconfig` `memory=10GB` waits for `wsl --shutdown` (stops workers and broker).
- Tailscale serve: `https://old.tailff0f31.ts.net/`. GPU jobs wait for 6144 MiB free.
- Host has `codegraph` (telemetry on unless `CODEGRAPH_TELEMETRY=0`), `uv`, `graphify`; hooks resync `.codegraph-wsl/`.
