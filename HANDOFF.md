# Handoff — 2026-12-04

## State
- Image and broker current through #299 (guard-shell fix); hub only, `old` runs older code.
- Pending: `setup --no-host --no-login` (skill changes, Codex rules/lint); plain `setup` (host status lines); `host-tests allow gitgiant/hauptling`.
- Live delegator work: `hauptling resume --repo gitgiant/hauptling` (d_5b39bc).

## Unverified
- Dashboard views, real TUIs, Docker lifecycle, parking, watchdog, several hosts, Claude CLI mod, today's gate/report checks: see PRD "Unverified live:" notes.

## Open
- `old` accepts spawns but never starts them; spawn with `--host hub`.
- Rebaser can fail locking `.git/config`; mail the implementer if it idles.
- Improve ip_69dfd5 (oversized file dumps) has 7 cases since its fix: the fix isn't working.
- Local Qwen workers can loop for hours on a file that never lands, or claim gate failures are pre-existing; check the clone and the base check.
- Restarting desktop llama.cpp strands pi workers mid-turn; `unstick` misses it: check screens, `hauptling restart`.
- Qwen4-35B-A3B on the desktop: user downloads UD-Q3_K_XL + llama.cpp ≥ b12969, then swap preset with `--n-cpu-moe ~30`.

## This machine
- Desktop llama.cpp b12921: Qwen3.6, np=3, ctx 262144 (router preset on the desktop); 3 endpoint workers; no SSH key from here.
- Only `hl-w1` has sign-ins; console key spend includes another key's.
- `.wslconfig` memory change waits for `wsl --shutdown`; GPU jobs wait for 6144 MiB.
- Dashboards: `https://old.tailff0f31.ts.net/`, this host via Windows tailscale.exe `https://shittylappy.tailff0f31.ts.net`.
- Vendor reserves: codex 10, agy 10, claude 5 (`~/.hauptling/config.json`).
