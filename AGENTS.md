# Hauptling — notes for agents

Design and every decision: `PRD.md`. Current state and open items: `HANDOFF.md` — read it at session start.

## Conventions

- Plain ESM `.mjs`, JSDoc, `node:test` (`npm test`), no build step, no npm dependencies. The dashboard is vanilla JS in `web/dashboard/`.
- Delegators record decisions in `PRD.md` before building. Workers record decisions and "Unverified live" steps in `.hauptling/decisions.md` or their report. Workers may edit `PRD.md` only to resolve a rebase conflict. Design interviews: one question per message, lettered options and a recommendation.
- Work on a branch; when the work is done and `npm test` passes, fast-forward `main` and push it without asking.
- Code that runs inside workers (`vendors.mjs` prepare, `runner.mjs`, the CLI) is baked into the worker image: after changing it, run `hauptling image`, then `hauptling broker restart`.
- The egress proxy (`src/egress.mjs`) runs the worker image too, but is only replaced when no worker or test container runs. To roll it out now: `hauptling setup --no-host --no-login` (add `--slots N` if not 3); it rebuilds the image, replaces the proxy (open connections drop) and restarts the broker.

## Gotchas on this host (WSL2)

- Docker won't (re)start from a shell whose open-files soft limit is above 524288: `(ulimit -Sn 1024; sudo service docker start)`.
- `sudo` needs a real terminal: run `hauptling setup` in a WSL terminal, not through Claude Code's `!`.
- Kill processes by PID; `pkill -f` inside a bash command matches its own shell.
- Screenshots: headless Edge (`msedge.exe --headless --screenshot`, fresh `--user-data-dir`). It fires at page load, before SSE data arrives; `--virtual-time-budget` hangs on SSE pages.
- git is old: no `git init -b`.

## HANDOFF.md

A snapshot of what the next session needs and can't find elsewhere: current state, unverified work, open items. Hauptling workers never edit it (they write `.hauptling/decisions.md` and their report); interactive sessions, at their end, rewrite it rather than append to it:

- Dated at the top.
- Hard limits: ≤ 30 lines, ≤ 2500 characters, one item per line, each ≤ 200 characters. Over a limit, prune; don't pack more into a line.
- Prune on every rewrite: drop what's done, verified, fixed, superseded or recorded elsewhere (decisions → `PRD.md`, history → `git log`, lasting conventions and gotchas → this file).
- Group similar items into one line, not one per feature.
- Delegators put step-by-step checks in the feature's "Unverified live:" note in `PRD.md`.
- An unverified item nobody has checked for ~7 days moves to that note or is dropped.

Done when the limits hold (`wc -l -m HANDOFF.md`) and every line is still true today and appears nowhere else.
