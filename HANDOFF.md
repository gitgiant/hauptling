# Handoff — 2026-12-04

## State
- Image `c8c4ce0d5524` / broker #247 (hub); `old` runs older code.
- Skill changes wait for `setup --no-host --no-login`; pending restart for Codex rules/lint.
- Plain `setup` (host status lines) and `host-tests allow gitgiant/hauptling` remain pending; egress restarts stay 0.

## Unverified
- Dashboard browser/layout, usage refresh, sign in/out, queue, host and local stats views: see PRD feature notes.
- Real TUIs, Docker lifecycle, vendor autonomy, parking, starts, watchdog and test scaling: see PRD feature notes.
- Several-host behavior, Claude CLI mod, CodeGraph and event quieting: see PRD feature notes.

## Open
- nullpunkt: unpushed `b9a0f6e8` in `.worktrees/claude_opus-5-5_d72c0`; discard main MCP edits, then sync.
- Rebaser can fail locking `.git/config`; mail the implementer if it idles.
- `old` accepts codex spawns (3 slots free) but never starts them; respawn with `--host hub`. Hub manual 0% quota row is harmless.
- Desktop local endpoint hung 2026-12-04 ~05:00 UTC (local workers sat 2 h at Working), answered again ~06:15; `local test desktop` first.
- Improve: ip_69dfd5 has 7 cases since its fix (fix not working); ip_7bbfaf's worker fd8ed is gone.
- Local Qwen workers can loop for hours re-writing a file that never lands; check `git status` in the clone.

- Building PRD "Enforce in code, not prose" parts 1, 3, 5-6 (delegator d_5b39bc); part 2 done; part 5 waits for part 3; part 1 needs `hauptling image` after merge.
- Over SSH the band's H can't open a browser; OSC 52 copy in flight (PRD "H link over SSH").

## This machine
- Only `hl-w1` has sign-ins; console key spend includes another key's.
- Stale tmux sessions `login-hl-w2-agy`, `login-hl-w3-agy` (`-L hauptling`).
- `.wslconfig` memory change waits for `wsl --shutdown`; GPU jobs wait for 6144 MiB.
- Tailscale serve: `https://old.tailff0f31.ts.net/`; this host's dashboard via Windows tailscale.exe at `https://shittylappy.tailff0f31.ts.net`.
- Vendor reserve now codex 10, agy 10 (90% limit), claude 5 (`~/.hauptling/config.json`).
