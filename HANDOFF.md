# Handoff — 2026-11-30

## State
- `main` pushed; image `b53ca09487dc` built and broker restarted on this host after it; #70, #72 merged later (restart unconfirmed). Satellites not restarted.
- Pending: `hauptling setup --no-host --no-login` (egress, skill, mod). Then check egress restarts stay 0.
- Flows v1 (`hauptling flow`, PRD "Flows") is on branch `claude/fervent-curie-ucvu2c`, not merged. After merging: `hauptling image`, `hauptling broker restart`.
- Pending: `hauptling host-tests allow gitgiant/hauptling`; plain `hauptling setup` re-run installs the host status lines.

## Unverified (details: "Unverified live:" notes in `PRD.md`)
- Browser, layout: Dashboard layout (strip, stacked, header), Host info, Host info: debug, Header tidy-up, Start progress, favicon.
- Browser, controls: Queue priority, Update from the dashboard, Unstick, gate/automerge, host gate chip, Usage refresh, Sign in/out, Disabling a vendor.
- Browser, other: Several hosts part 3, Delegators on the dashboard, Typing feels instant, Web terminal size, Scrollback, Parking screen.
- Real TUIs/Docker: Parking, Paused workers give way, Starts never stay stuck, Standing checks, No stuck agents, lifecycle controls.
- Real TUIs: vendor autonomy and agy Claude models (no such agy worker run), Slots per vendor, `--effort`, Codex `mcp_servers={}`, API keys.
- Real jobs: Tests scale with the host, test restart adoption, Watchdog, GPU `pause --now`/VRAM wait, Host tests in the gate.
- Real setup: Several hosts, Claude CLI mod, Brought back after its report, CodeGraph use (nullpunkt).
- Real workers: Flows (never run in a container).
- Real events: Token economy stage 3 (`[headroom]`), `spent:` line, `wait --until-event`, Busy is not down.

## Open
- Placement ignores satellite usage.
- nullpunkt: unpushed `b9a0f6e8` in `.worktrees/claude_opus-5-5_d72c0`. Discard main's `.mcp.json`, `.codex/hooks.json` edits, then sync (restarts the game).
- Unknown: can Codex/agy drop a repo's MCP servers; agy's bare config, `context_pct`, API key vs OAuth.
- `test/host-runner.test.mjs`: 2 kill/cancel tests fail in the cloud container (also without the flow change); not checked on WSL.
- Codex prices in `models.json` are `null` (cost "unknown"). Only WSL tested.

## This machine
- Only `hl-w1` holds sign-ins (Claude set to 3; `hauptling signins claude 1` shares it). Console key spend includes another key's.
- Stale tmux sessions `login-hl-w2-agy`, `login-hl-w3-agy` (`-L hauptling`) open; user told.
- `.wslconfig` `memory=10GB` waits for `wsl --shutdown` (stops all workers and the broker).
- Tailscale serve: `https://old.tailff0f31.ts.net/`. GPU jobs wait for 6144 MiB free (~6.2–6.7 GB with desktop), so may queue.
- Host has `codegraph` (telemetry on unless `CODEGRAPH_TELEMETRY=0`), `uv`, `graphify`; hooks resync `.codegraph-wsl/`.
