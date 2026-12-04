# Handoff — 2026-12-04

## State
- Image `d6fa65de354f` / broker #243 (hub); `old` runs older code.
- Skill changes wait for `setup --no-host --no-login`; pending restart for Codex rules/lint.
- Plain `setup` (host status lines) and `host-tests allow gitgiant/hauptling` remain pending; egress restarts stay 0.

## Unverified
- Dashboard browser/layout, usage refresh, sign in/out, queue, host and local stats views: see PRD feature notes.
- Real TUIs, Docker lifecycle, vendor autonomy, parking, starts, watchdog and test scaling: see PRD feature notes.
- Several-host behavior, Claude CLI mod, CodeGraph and event quieting: see PRD feature notes.
- Live rollout checks for recent worker and broker changes remain in their PRD "Unverified live" notes.

## Open
- nullpunkt: unpushed `b9a0f6e8` in `.worktrees/claude_opus-5-5_d72c0`; discard main MCP edits, then sync.
- Rebaser can fail locking `.git/config`; mail the implementer if it idles.
- `old` has an outdated codex quota row and queued task; hub manual 0% quota row is harmless.
- Broker log: `decide …: table decision_calls has no column named state` (200+ times); schema migration missing, not queued.
- Local Qwen workers can loop for hours re-writing a file that never lands; check `git status` in the clone.

## This machine
- Only `hl-w1` has sign-ins; console key spend includes another key's.
- Stale tmux sessions `login-hl-w2-agy`, `login-hl-w3-agy` (`-L hauptling`).
- `.wslconfig` memory change waits for `wsl --shutdown`; GPU jobs wait for 6144 MiB.
- Tailscale serve: `https://old.tailff0f31.ts.net/`.
