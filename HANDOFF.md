# Handoff — 2026-12-01

## State
- `main` pushed; image `b53ca09487dc` built, broker restarted after it; #70, #72 merged later (restart unconfirmed). Satellites not.
- Not live (image + broker restart + `setup --no-host --no-login`): Flows v1, test loop 1, Leaner sessions A, C, Factory 1–3.
- Pending: plain `setup` (host status lines), `host-tests allow gitgiant/hauptling`; egress restarts stay 0.
- Factory part 3 (deterministic core) on branch `factory-part3`, unmerged; parts 4 (goals), 5 decided in `PRD.md`. Next: build 4.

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
- Only `hl-w1` holds sign-ins (Claude: 3; `signins claude 1` shares it). Console key spend includes another key's.
- Stale tmux sessions `login-hl-w2-agy`, `login-hl-w3-agy` (`-L hauptling`).
- `.wslconfig` `memory=10GB` waits for `wsl --shutdown` (stops all).
- Tailscale serve: `https://old.tailff0f31.ts.net/`. GPU jobs wait for 6144 MiB.
- Host has `codegraph` (telemetry on unless `CODEGRAPH_TELEMETRY=0`), `uv`, `graphify`; hooks resync `.codegraph-wsl/`.
