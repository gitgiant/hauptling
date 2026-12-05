# Handoff — 2026-12-05

## State
- Image and broker current through #323 (incl. #313 prefer-local→paid, #316 honest dash labels/merge button, #321 stuck-review auto-merge).
- Pending: `setup --no-host --no-login` (skill changes, Codex rules/lint); plain `setup` (host status lines); `host-tests allow gitgiant/hauptling`.
- Live delegator work: `hauptling resume --repo gitgiant/hauptling` (d_5b39bc); nothing running at handoff.

## Unverified
- #321: next minor-only stuck review or minor partial should merge with `[review-stuck-merged]`, no delegator action.
- #316: Merge on a conflicting PR should request a rebase; #309 reviewer replacement past budget. See PRD "Unverified live:".
- Dashboard views, real TUIs, Docker lifecycle, parking, watchdog, several hosts, Claude CLI mod: PRD "Unverified live:" notes.

## Open
- Claude Code auto mode blocks the delegator's `hauptling merge` past a review; user can add allow rule `Bash(hauptling merge:*)`.
- `old` accepts spawns but never starts them; spawn with `--host hub`.
- Improve ip_69dfd5 (oversized file dumps) keeps recurring after fixes; ip_1fb4fd workers find nothing to change.
- Qwen4 workers: correct code, $0, but every task bounces once for no test; c9973 hit the 120-turn limit. Stress the test step in local rules.
- User asked: no new local implementation tasks; move improve approvals that land on local to paid (`improve approve P --vendor codex`).
- Restarting desktop llama.cpp strands pi workers mid-turn; `unstick` misses it: check screens, `hauptling restart`.

## This machine
- Desktop llama.cpp router: qwen4-35b-a3b, np=2, ctx 262144, endpoint `--workers 1` (RAM-bound; 2 workers halve tok/s); no SSH key from here.
- Desktop XMP (6000 MT/s) enabled by user 2026-12-05 but unconfirmed; tok/s didn't rise (~34).
- Only `hl-w1` has sign-ins; console key spend includes another key's.
- `.wslconfig` memory change waits for `wsl --shutdown`; GPU jobs wait for 6144 MiB.
- Dashboards: `https://old.tailff0f31.ts.net/`, this host via Windows tailscale.exe `https://shittylappy.tailff0f31.ts.net`.
- Vendor reserves: codex 10, agy 10, claude 5 (`~/.hauptling/config.json`).
