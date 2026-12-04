# Handoff — 2026-12-04

## State
- Image `c8c4ce0d5524` / broker #247 (hub); `old` runs older code.
- Pending: `setup --no-host --no-login` (skill changes, Codex rules/lint); plain `setup` (host status lines); `host-tests allow gitgiant/hauptling`.
- Live delegator work: `hauptling resume --repo gitgiant/hauptling` (d_5b39bc).

## Open
- `old` accepts codex spawns (3 slots free) but never starts them; respawn with `--host hub`. Hub manual 0% quota row is harmless.
- Rebaser can fail locking `.git/config`; mail the implementer if it idles.
- Restarting desktop llama.cpp strands pi workers mid-turn; `unstick` misses it: check screens, `hauptling restart`.
- Desktop local endpoint hung 2026-12-04 ~05:00 UTC (local workers sat 2 h at Working), answered again ~06:15; `local test desktop` first.
- Improve: ip_69dfd5 has 7 cases since its fix (fix not working); ip_7bbfaf's worker fd8ed is gone.
- Local Qwen workers can loop for hours re-writing a file that never lands; check `git status` in the clone.
- Building PRD "Enforce in code, not prose" parts 1, 3, 5-6 (delegator d_5b39bc); part 2 done; part 5 waits for part 3; part 1 needs `hauptling image` after merge.
- Over SSH the band's H can't open a browser; OSC 52 copy in flight (PRD "H link over SSH").

## This machine
- Desktop llama.cpp: Qwen3.6, np=3, ctx 262144 (preset on the desktop); 3 endpoint workers.
- Only `hl-w1` has sign-ins; console key spend includes another key's.
- `.wslconfig` memory change waits for `wsl --shutdown`; GPU jobs wait for 6144 MiB.
- Dashboards: `https://old.tailff0f31.ts.net/`, this host via Windows tailscale.exe `https://shittylappy.tailff0f31.ts.net`.
- Vendor reserves: codex 10, agy 10, claude 5 (`~/.hauptling/config.json`).
