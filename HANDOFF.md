# Handoff — 2026-12-05 (23:00 UTC)

## State
- Image, egress proxy and broker current through #332; #334 (Improve inbox: open first, approved green) merged after.
- Delegator d_5b39bc: no agents, idle. User moved focus to gitgiant/nullpunkt (own delegator, host tmux `dlg-gitgiant-nullpunkt-8f7a`).
- Pending: plain `setup` (host status lines); `host-tests allow gitgiant/hauptling`.

## Unverified
- #321: next minor-only stuck review or minor partial should merge with `[review-stuck-merged]`, no delegator action.
- #316: Merge on a conflicting PR should request a rebase; #309 reviewer replacement past budget. See PRD "Unverified live:".
- #331: idle Codex worker now woken for mail (watch next Codex test result/reply).
- Dashboard views, real TUIs, Docker lifecycle, parking, watchdog, several hosts, Claude CLI mod: PRD "Unverified live:" notes.

## Open
- Bug: a worker killed while spawning on `old` came back as a new agent (ff17e → e7d19), duplicating a task. `old` started 0ba46 fine since.
- Auto mode blocks `hauptling merge` past a review and `repo check` on third-party repos; user runs them (`!`) or adds allow rules.
- Every vendor's first report bounces for no recorded test (Qwen4, Codex, agy alike); stress `test request` before report in worker rules.
- ip_1fb4fd (local full-suite tests, git push) now watching after #328 + fix: 0 hits since; reopen only if it recurs. ip_69dfd5 recurs.
- Dashboard "New delegator": CLI prompts (folder trust, "teach auto mode") needed a host terminal; dashboard keys may not reach them.
- User asked: no new local implementation tasks; move improve approvals that land on local to paid (`improve approve P --vendor codex`).
- Local endpoints flap down/up (`[local-down]` twice in 30 min); restarting desktop llama.cpp strands pi workers: check screens, `restart`.
- agy Claude/GPT quota spent until 2026-12-11; agy Gemini week 89%.

## This machine
- Desktop llama.cpp router: qwen4-35b-a3b, np=2, ctx 262144, endpoint `--workers 1` (RAM-bound); no SSH key from here.
- Desktop XMP (6000 MT/s) unconfirmed; tok/s ~34. Check `Get-CimInstance Win32_PhysicalMemory` ConfiguredClockSpeed.
- Only `hl-w1` has sign-ins; console key spend includes another key's.
- `.wslconfig` memory change waits for `wsl --shutdown`; GPU jobs wait for 6144 MiB.
- Dashboards: `https://old.tailff0f31.ts.net/`, this host via Windows tailscale.exe `https://shittylappy.tailff0f31.ts.net`.
- Vendor reserves: codex 10, agy 10, claude 5 (`~/.hauptling/config.json`).
