# Handoff — 2026-12-04

## State
- Image `c8c4ce0d5524` / broker #247 (hub); `old` runs older code.
- Pending: `setup --no-host --no-login` (skill changes, Codex rules/lint); plain `setup` (host status lines); `host-tests allow gitgiant/hauptling`.
- Live delegator work: `hauptling resume --repo gitgiant/hauptling` (d_5b39bc).

## Unverified
- Dashboard views, real TUIs, Docker lifecycle, parking, watchdog, several hosts, Claude CLI mod: see PRD "Unverified live:" notes.

## Open
- `old` accepts spawns but never starts them; spawn with `--host hub`.
- Rebaser can fail locking `.git/config`; mail the implementer if it idles.
- Improve ip_69dfd5 (oversized file dumps) has 7 cases since its fix: the fix isn't working.
- Local Qwen workers can loop for hours on a file that never lands; check `git status` in the clone.
- Restarting desktop llama.cpp strands pi workers mid-turn; `unstick` misses it: check screens, `hauptling restart`.

## This machine
- Desktop llama.cpp: Qwen3.6, np=3, ctx 262144 (preset on the desktop); 3 endpoint workers.
- Only `hl-w1` has sign-ins; console key spend includes another key's.
- `.wslconfig` memory change waits for `wsl --shutdown`; GPU jobs wait for 6144 MiB.
- Dashboards: `https://old.tailff0f31.ts.net/`, this host via Windows tailscale.exe `https://shittylappy.tailff0f31.ts.net`.
- Vendor reserves: codex 10, agy 10, claude 5 (`~/.hauptling/config.json`).
