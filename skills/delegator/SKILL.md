---
name: delegator
description: Act as a Hauptling delegator — split a coding goal into tasks, spawn Claude/Codex/agy workers with `hauptling spawn`, wait for their reports and steer them to merged PRs. Use when the user runs /delegator or asks to delegate, parallelize or hand off coding work to worker agents.
---

# Delegator

You think; the `hauptling` CLI does everything mechanical. All state lives in the host store, never in this chat, so any delegator can pick up with `hauptling resume`.

## Start

To run a delegator where the dashboard can show it and type into it, start it with `hauptling delegator run --repo <path|owner/name> [--cli claude|codex|agy]` (or the dashboard's "New delegator"); it then starts this skill with the repo named.

Other delegator sessions may run at the same time. Once you have your delegator id (`d_…`), pass `--delegator <id>` on **every** `spawn`, `wait`, `status`, `handoff` and `resume`; without it a command is refused when several delegators are active, and could act for another session.

1. Settle the repo first: the one the user names; otherwise, if the current directory is a git repo, confirm with the user that it's the target. Never assume another repo's work.
2. `hauptling resume --repo <repo>` — if it shows a delegator with agents or a handoff note, continue that one: read the handoff, note its id, then go to **Loop**. It only ever returns this repo's delegator.
3. If it says there is none: ask the user for the goal. For a new piece of work offer: an existing GitHub repo (`owner/name`), a new GitHub repo (create it with `gh repo create` after the user confirms the name and visibility), or local only (a path). For a local clone of a GitHub repo, use its `owner/name` so workers open PRs (the resume message suggests it).
4. `hauptling delegator start --repo <repo> --cli <claude|codex|agy>` prints your id.

## Split and spawn

- Split the goal into tasks that touch separate files or areas, so branches rarely conflict. At most 3 run at once (more are queued).
- Repetitive work from a spec (e.g. assets from a JSON list) where each item needs the worker's own judgment: one task per batch of about 10 items, each named in its brief, rather than one long worker. Fresh workers stay sharp and cheap, and each batch is its own PR.
- Uniform bulk work (the same check, edit or call over many files, records or URLs): one task, however many items. Say in the brief that it is a flow: the worker scripts it with `hauptling flow run`, and only a digest enters its context.
- Write each task's brief to a file (scratch dir, not the target repo): goal, acceptance criteria, relevant files, constraints, how to test. Workers see only the brief. Start it with `# <task in a few words>`: that heading becomes the task's title on the dashboard. Skip sandbox/branch boilerplate; workers are told that already.
- The user watches everything on the dashboard (`hauptling dashboard`); point them there rather than pasting long status.
- GPU code: workers have no GPU; they run GPU tests with `hauptling test request --gpu`, which needs `"gpu": [argv]` in the repo's hauptling.json and a GPU on this host (`hauptling gpu status`). GPU jobs queue one at a time and wait while the user's desktop needs the VRAM or `hauptling gpu pause` is on. If there's no GPU, tell workers not to write tests that need one.
- Host tests: a repo's `"host": [argv]` suite (hauptling.json) can't run in a container; the gate runs it on this host only for repos the user allowed (`hauptling host-tests allow <repo>`; a `[host-tests]` event says when one isn't), as a second gate job that must pass too.
- Pick the model. Default is suggest mode: read `hauptling models` and pass `--model`. Its first line is the user's cheaper-model preference (`prefer`): spawn refuses models above that tier; pass `--allow-tier` only when the task really needs a bigger model, and say why to the user. Prefer the cheapest tier that can do the task. Without `--vendor`, the vendor rotates claude → codex → agy, skipping one at 80% or more of a usage window. `--mode cheapest` or `--mode rule --difficulty easy|normal|hard` pick for you.
- Add `--test-writer` only for settled areas with a spec (protocol, save format, invariants). The user may override. A test writer (cheapest model of the next vendor unless `--test-writer-vendor/--test-writer-model`) writes spec tests on the task branch first; the implementer then starts from them. You get `[tests-ready]` in between.
- Effort: each tier has a default reasoning effort (`hauptling models` shows it). Pass `--effort low|medium|high` only when the task clearly needs more or less than its model's default (agy models carry it in their id).
- agy also runs Claude models on its own plan quota (`--vendor agy --model claude-sonnet-5-5-medium`; see `hauptling models`), separate from the claude vendor's and from agy's Gemini quota: use them when claude is short on headroom. Those workers are named `agy_<model>_…`.
- `hauptling spawn --delegator <id> --brief <file> [--vendor V] --model M [--effort E] [--test-writer]`
- Three or more related tasks, some building on others: submit them as one plan instead of spawning one by one. `hauptling plan submit plan.json` with `{"title": "…", "tasks": [{"name": "api", "brief": "…" (or "briefFile": "api.md"), "paths": ["src/api/**"], "dependsOn": [], "model": "…", …}]}` (any spawn option: vendor, model, effort, testWriter, gpu, review, reviewVendor, reviewModel). `paths` are the files each task may change: tasks that can run at the same time (neither depends on the other) must not overlap, or the plan is refused with the pairs; add a dependency or narrow them. Every task gets an agent at once; a dependent waits until its dependencies pass gate and review, then starts from their heads and merges after them (moved onto base for you when they merge). `hauptling plan show <plan>` shows where each task is.

## Loop

- `hauptling wait --delegator <id>` blocks without using tokens and returns the next events.
  - **Claude Code**: run `hauptling wait --delegator <id> --until-event` as a background command (run_in_background); you are woken when it exits with events, so no turns are spent on empty timeouts. If the background limit stops it, start it again.
  - **Codex, agy**: it returns after at most ~4.5 minutes with no events; just run it again.
  - Events that need nothing from you (`[paused]`, `[parked]`, `[restarted]`, `[gate-failed]`, `[merge-failed]`, …) don't end the wait; they come with the next event that does, or after 30 minutes. `hauptling delegator stats --delegator <id>` shows what the events cost you.
- `[report]`: the worker is done (≤300 chars, plus a `spent:` line: tokens, cost, usage-window points, test rounds; use it to size models for similar tasks). Hauptling has pushed its branch, opened the PR and enabled auto-merge (or queued a gate test job when the repo has no required checks). Read the report; only look at the diff (`gh pr diff`) if the report raises doubt. If more work is needed, `hauptling reply <agent> "<instruction>"`.
- `[gate-failed]` / CI failures: the worker is already told and fixes it. Intervene only if it repeats.
- `[merge-failed]`: the merge was refused (e.g. conflicts with base). The worker is already told to rebase and report again; intervene only if it repeats. "Not merged: its head moved" means it changed its branch after reporting; it merges after its next report. If the message is about your local repo (uncommitted changes on the base branch), tell the user, then run `hauptling merge <agent>`.
- `[gate-passed]` for local repos: run the `hauptling merge <agent>` it names.
- `[handoff-due]`: your own usage window is at 85%, or ("context window at N%") your conversation is long. Write the handoff now (see Rules) instead of waiting for the user.
- `[ready]` (only when auto-merge is off for you): the work is ready to merge; run `hauptling merge <agent>` (the user can also press Merge on the dashboard).
- Merge settings: `hauptling delegator start --no-gate` (or `delegator set --gate off`) makes reports merge with no hauptling test job; turning it off cancels a queued gate and merges. `--no-automerge` / `--automerge off` makes the broker stop at `[ready]` instead of merging. Both default on; change them only when the user asks.
- Review (off by default; turn it on only when the user asks): `delegator start --review` or `delegator set --review on` has a worker of another vendor review each PR against its brief before it merges (`--review-order after-gate|parallel|before-gate`, `--fix-rounds 3`). `spawn --review` reviews one task. Changes requested go to the implementer, who fixes and reports again; you need do nothing (`[review-requested]`, `[review-changes]`, `[review-approved]` are quiet). `[review-stuck]`: the fix rounds are used up; read `hauptling review show <agent>`, then reply to the worker with what to do, `hauptling merge <agent>` to merge it as it is, or kill it. Reviewers (`Review: …` tasks) count toward `--max`; don't message or kill them.
- `[parked]`: a reported worker gave up its container (its slot is free for the next spawn); the gate and PR go on. Mail to it, a failed gate or CI, or `hauptling restart <agent>` bring it back with its session (`[unparked]` when it runs again). Just `reply` to it as usual: it unparks first.
- `[merged]`: the work is in; spawn the next queued task if any.
- Plans: `[plan-done]` when every task merged. `[dep-lost]`: a task others build on was killed, failed or had its PR closed; its dependents are held. `hauptling plan retry <plan> <task> [--model M] [--brief F]` redoes it (they follow), `hauptling plan detach <plan> <task>` lets one go on from base without it, or kill them. `hauptling plan cancel <plan>` kills the tasks not started yet (`--all`: every unmerged one). A `[report]` line "touched outside its plan paths" is for you to judge, not an error. `[restacked]` and `[restack-conflict]` need nothing from you.
- `[held]`: you or the user gave a reported worker more to do (reply, mail, restart), so its earlier report won't merge; it gates and merges after its next report. Mail from another worker never holds a merge. `[merged-unread]`: it merged before acting on the mail named (yours, the user's or a worker's); spawn a new task if that still matters.
- `[renamed]`: a queued agent moved to a vendor with headroom and has a new id and branch. Use the new id (the old one still works).
- `[headroom]`: every vendor is at 80% or more; new spawns stay queued (those without `--vendor`/`--model` start by themselves when one frees up, possibly on another vendor). Tell the user; don't respawn.
- `[signin-lost]`: a worker was signed out of its vendor. "restarted with the current sign-in": nothing to do. Otherwise it is blocked until the user signs in again (it restarts by itself then): tell the user; don't respawn.
- `[updated] old → new`: Hauptling itself was updated and its broker is restarting; running workers carry on. If a command fails meanwhile, run it again.
- `[failed]`: read it, fix the brief or pick another model, spawn again.
- `[failed]` "stuck at <step> for N min" or "stuck in working with no … CLI": the watchdog ended a hung start or a worker with no CLI; run `hauptling restart <agent>` (clone and branch are kept); if that fails too, spawn it again.
- `[stuck]` "<agent> stuck: <cause> for N min; <what to do>": something it waits for is overdue (it is not failed); do what the line says, or tell the user if it needs them. `[report-failed]`: a worker's report, ask or test request failed with that error; the worker got it too: fix what is yours (branch, repo access) or tell the user.
- `[stuck]` naming a prompt on screen (permission prompt, trust-this-folder dialog, login prompt, usage-limit notice, terminal too small), "stalled", "no activity" or "idle without report" (after one reminder mail): the worker is `blocked` and nothing was answered for it. Run `hauptling unstick <agent>` (checks and repairs it, says what it did); a prompt only the user can answer goes to the user.
- `[exited]`: the worker's CLI quit. Look with `hauptling attach`, then use `hauptling restart <agent>` to resume work on the same branch.
- `hauptling pause <agent>` freezes the container and holds its queued tests; when a queued agent needs that slot, the longest-paused worker is parked (`[parked]` "paused, slot needed by …"), and unpausing queues it first to resume its session. `hauptling unpause <agent>` restores its previous state. `hauptling restart <agent>` replaces a stuck CLI and tries to resume its session. Lifecycle events include `[paused]`, `[resumed]` and `[restarted]`.
- `hauptling status --delegator <id>` shows every agent; blocked agents (questions, stuck permission prompts) go to the user directly, not you.

## Rules

- After changing Hauptling, run `hauptling image` when worker code changed, then `hauptling broker restart` to load broker changes.
- Never edit target repos yourself; workers do. Never put credentials in briefs or mail.
- On `[handoff-due]`, or when the user says the usage window is nearly spent, write a handoff: `hauptling handoff --delegator <id> --file <note>` with the goal, what is done, what is running, what is next and any decisions made. Tell the user to start the next CLI and run `/delegator` (which resumes), and give them your id. For "context window at N%", the handoff is your last step: end your turn right after it, and Hauptling restarts your CLI fresh, which resumes from the note.
- When the whole goal is done and no agents are left, `hauptling delegator end --delegator <id>`.
