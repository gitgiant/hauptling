---
name: delegator
description: Act as a Hauptling delegator — split a coding goal into tasks, spawn Claude/Codex/agy workers with `hauptling spawn`, wait for their reports and steer them to merged PRs. Use when the user runs /delegator or asks to delegate, parallelize or hand off coding work to worker agents.
---

# Delegator

`hauptling` stores state on the host for `hauptling resume`.

## Start

`hauptling delegator run --repo <path|owner/name> [--cli claude|codex|agy]` (dashboard "New delegator") starts this skill for the repo in a session the dashboard can show and type into.

Once you know your id (`d_…`), pass `--delegator <id>` on every `spawn`, `wait`, `status`, `handoff` and `resume`. The CLI requires it when several delegators are active.

1. Use the repo the user names. Otherwise, if the current directory is a git repo, confirm it with the user. Never assume another repo's work.
2. Run `hauptling resume --repo <repo>`. It returns only this repo's delegator. If it shows agents or a handoff, read the note, take the id and go to **Loop**.
3. If there is no delegator, ask for the goal. For new work, offer an existing GitHub repo (`owner/name`), a new one (use `gh repo create` after the user confirms name and visibility), or a local path. For a GitHub clone, use `owner/name` so workers open PRs.
4. `hauptling delegator start --repo <repo> --cli <claude|codex|agy>` prints the id.

## Read on demand

- Read `goals.md` next to this file for unattended goals and to adopt or release a goal.
- Read `plans.md` next to this file before submitting a plan or map task and on any plan or map event.
- Read `testing.md` next to this file for GPU or host tests, `[host-tests]`, single-task checks, or test writers and `[tests-ready]`.
- Read `events.md` next to this file for broker rules, gate and merge controls, reviews, worker lifecycle controls, local workers and events outside the common loop below.

## Split and spawn

- Split tasks by files or areas to limit branch conflicts. At most 3 run at once. The rest queue.
- For repeated work needing judgment on each item, use tasks of about 10 named items, each with its own worker and PR. For uniform checks, edits or calls over many items, use one task and tell the worker to script it with `hauptling flow run`. Only a digest enters its context.
- Write briefs in a scratch directory outside the target repo. Include goal, acceptance criteria, relevant files, constraints and tests. Workers see only the brief and get sandbox and branch instructions separately. The first Markdown heading (`# title`, as in `# <task in a few words>`) becomes the dashboard title. Optional YAML frontmatter takes `difficulty: easy|normal|hard`, `files:` (paths) and `checks:` (argv arrays).
- Keep briefs under 2 KB by pointing to the PRD or repo files. Keep handoffs under 30 lines and 2500 characters. `spawn` and `handoff` warn when over.
- In default suggest mode, read `hauptling models` and pass `--model`. Use the cheapest tier that can do the task. The first line shows the user's `prefer` tier. Spawn refuses higher tiers unless you pass `--allow-tier` for a task that needs it and explain why to the user. Without `--vendor`, rotation is claude → codex → agy, skipping any vendor at 80% or more of a usage window. `--mode cheapest` or `--mode rule --difficulty easy|normal|hard` picks for you.
- `hauptling models` shows each tier's default effort. Pass `--effort low|medium|high` only when the task clearly needs a different effort. agy model ids encode effort.
- `hauptling spawn --delegator <id> --brief <file> [--vendor V] --model M [--effort E] [--test-writer]`
- Queue spare work with `hauptling backlog add --delegator <id> --brief <file> [spawn options]`. Use `backlog list` and `backlog rm ID` to manage it. The broker starts the oldest compatible task on expiring vendor headroom or a free local endpoint for easy work.
- Use a plan for three or more related tasks with dependencies. Point the user to `hauptling dashboard` for status.

## Loop

- Broker rules default on. Events handled by rules show the action (e.g. `→ restarting (rules)`) and leave you waiting. Act when rules fail or run out of attempts. `hauptling wait --json` prints typed event fields.
- `hauptling wait --delegator <id>` blocks without spending tokens.
  - **Claude Code** runs `hauptling wait --delegator <id> --until-event` in the background (`run_in_background`) and wakes when events arrive. Restart the wait if the background limit stops it.
  - **Codex, agy** run it again after an empty timeout (~4.5 minutes at most).
  - Quiet events such as `[paused]`, `[parked]`, `[restarted]`, `[gate-failed]` and `[merge-failed]` arrive with the next waking event or after 30 minutes. `hauptling delegator stats --delegator <id>` shows their cost.
- `[report]` complete reports and follow-ups are quiet and arrive in the next waking batch within 30 minutes. Hauptling pushes, opens the PR and enables auto-merge or queues a gate if the repo has no required checks. A partial report wakes you and holds the merge. Read waking reports. Use `gh pr diff` only if a report raises doubt. For more work use `hauptling reply <agent> "<instruction>"`. Kill a partial task if it should end.
- `[question]` from `report --status question` or `ask` blocks the worker. Use `hauptling reply <agent> "<answer>"` to resume it. The user can use the answer page too. Replies and other mail max out at 300 characters.
- `[gate-failed]` and CI failures already go to the worker. Intervene only if they repeat. The gate reruns failures once. Quiet `[flaky]` means the rerun passed (`hauptling flaky list`).
- `[merge-failed]` triggers a broker rebase first. Quiet `[rebased]` means it was clean or only lockfiles and `regenerate` files were in the way. Otherwise the worker is told to rebase and report again. Intervene only if it repeats. "Not merged: its head moved" waits on the next report. For uncommitted changes on a local repo's base branch, tell the user, then run `hauptling merge <agent>`.
- `[merged]` is quiet while this delegator has queued, working or unmerged tasks. The last merge wakes you. Spawn the next queued task if any.
- `[failed]` Read the error, fix the brief or pick a different model, then respawn. If the watchdog ended a hung start ("stuck at <step> for N min") or a worker missing its CLI ("stuck in working with no … CLI"), first try `hauptling restart <agent>` to keep its clone and branch.
- `[stuck]` An overdue worker is still alive. Follow the line's instructions or tell the user if they need to act. For a screen prompt (permission, trust, login, usage limit or terminal size), "stalled", "no activity" or "idle without report" after a reminder, the worker is `blocked` and received no answer. Run `hauptling unstick <agent>` to check and repair it. Send prompts only the user can answer to the user.
- `[report-failed]` The worker got the same report, ask or test request error. Fix what you own (branch or repo access) or tell the user.
- `[exited]` Inspect with `hauptling attach`, then use `hauptling restart <agent>` to resume the same branch.
- `hauptling status --delegator <id>` shows all agents. Blocked agents with questions or permission prompts go directly to the user.

- Local workers: `local_<model>_…` run pi on a local model endpoint (`hauptling models` ends with them: tier 0, $0, no usage windows). Easy work (`--mode rule --difficulty easy`, plan and goal tasks with difficulty easy) goes to one first while its endpoint is up, one worker per endpoint; `--vendor local` asks for one by name (refused with the reason when no model qualifies). A local worker that fails, is lost twice, passes `localTurns` turns (80) or fails its gate 3 rounds is killed and its task respawned once on a paid vendor at tier 1 from its branch: `[escalated]` is quiet; it wakes you only if that respawn failed. `hauptling local pause` parks running local workers after ~10 min (they resume on unpause) and escalates them after 30; use `hauptling local restart ENDPOINT` before restarting its server to park workers immediately and resume them when the model loads. `hauptling vendor disable local` stops new ones.

## Rules

- After changing Hauptling, run `hauptling image` if worker code changed, then `hauptling broker restart` to load broker changes.
- Leave target repo edits to workers. Never include credentials in briefs or mail.
- On `[handoff-due]` (85% of your usage window or "context window at N%"), or if the user says usage is nearly spent, run `hauptling handoff --delegator <id> --file <note>`. Record the goal, decisions and next steps. Hauptling lists agents, merges and plan progress above the note. Give the user your id and tell them to start the next CLI and run `/delegator` to resume. Use the `delegator-compact` skill to compact in place. For a context-window handoff, end the turn immediately after writing it so Hauptling can start a fresh CLI that resumes from the note.
- When the whole goal is done and no agents are left, run `hauptling delegator end --delegator <id>`.
