# Handoff — 2026-12-05

## State
- Image and broker current through #326 (base image: cmake/ninja/clang/pkg-config/uv/poetry; Rust `hauptling.Dockerfile` template).
- Pending: `setup --no-host --no-login` (skill changes, Codex rules/lint); plain `setup` (host status lines); `host-tests allow gitgiant/hauptling`.
- Live delegator work (d_5b39bc): PRD "Rust, Python and C repos" + "Repo egress hosts": c9d33 detect/venv, 21669 `repo check`, c15fd egress.

## Unverified
- #321: next minor-only stuck review or minor partial should merge with `[review-stuck-merged]`, no delegator action.
- #316: Merge on a conflicting PR should request a rebase; #309 reviewer replacement past budget. See PRD "Unverified live:".
- Dashboard views, real TUIs, Docker lifecycle, parking, watchdog, several hosts, Claude CLI mod: PRD "Unverified live:" notes.

## Open
- Claude Code auto mode blocks the delegator's `hauptling merge` past a review; user can add allow rule `Bash(hauptling merge:*)`.
- `old` accepts spawns but never starts them; spawn with `--host hub`.
- Improve ip_1fb4fd: 3 workers found nothing to change, re-approved again (local 25ccb); recommend reject. ip_69dfd5 recurs after fixes.
- Every vendor's first report bounces for no recorded test (Qwen4, Codex, agy alike); stress `test request` before report in worker rules.
- User asked: no new local implementation tasks; move improve approvals that land on local to paid (`improve approve P --vendor codex`).
- Idle Codex workers never get mail (test results, replies stay unseen); 6c8bd fixing. Workaround: `docker exec hl-<agent> tmux send-keys` a line + Enter.
- Restarting desktop llama.cpp strands pi workers mid-turn; `unstick` misses it: check screens, `hauptling restart`.

## This machine
- Desktop llama.cpp router: qwen4-35b-a3b, np=2, ctx 262144, endpoint `--workers 1` (RAM-bound; 2 workers halve tok/s); no SSH key from here.
- Desktop XMP (6000 MT/s) unconfirmed; tok/s didn't rise (~34). Check `Get-CimInstance Win32_PhysicalMemory` ConfiguredClockSpeed.
- Qwen4 record (all $0): #304, #312 merged; 2 clean rebases (#264, #313); c9973 hit 120 turns → Haiku.
- Only `hl-w1` has sign-ins; console key spend includes another key's.
- `.wslconfig` memory change waits for `wsl --shutdown`; GPU jobs wait for 6144 MiB.
- Dashboards: `https://old.tailff0f31.ts.net/`, this host via Windows tailscale.exe `https://shittylappy.tailff0f31.ts.net`.
- Vendor reserves: codex 10, agy 10, claude 5 (`~/.hauptling/config.json`).
