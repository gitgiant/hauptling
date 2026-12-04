# Additional events and controls

## Broker rules

- Rules (on by default; `delegator start --no-rules` or `delegator set --rules off`): the broker handles routine events itself and the line says so, e.g. `[exited] … → restarting (rules)`; those don't wake you. It restarts an exited worker or a hung start once (then spawns it afresh once), restarts after network, rate-limit or out-of-memory failures, runs `unstick` once per stuck cause, merges a local repo's passed gate, and answers the first "keep iterating?" test-round ask. You see such an event as before (waking, with "rules: … failed" or no rules note) only when its action failed or its limit is spent: then act as below. `hauptling wait --json` prints the events' typed fields.

## Gate and merge controls

- `[failure-digest]` (quiet): a local-model digest of a long gate/CI failure (failing tests, first error, file:line), with the command for the full output. Nothing to do; read it only when looking into the failure.
- `[protected]`: its change touches a protected path (`.github/**`, `.env` files, or the repo's `protect` globs) or is over `maxDiffLines`; it passed but doesn't merge. Tell the user; `hauptling allow <agent>` (the user's call) merges it, or reply with what to change.
- `[gate-passed]` for local repos: run the `hauptling merge <agent>` it names.
- `[ready]` (only when auto-merge is off for you): the work is ready to merge; run `hauptling merge <agent>` (the user can also press Merge on the dashboard).
- Merge settings: `hauptling delegator start --no-gate` (or `delegator set --gate off`) makes reports merge with no hauptling test job; turning it off cancels a queued gate and merges. `--no-automerge` / `--automerge off` makes the broker stop at `[ready]` instead of merging. Both default on; change them only when the user asks.

## Review

- Review (off by default; turn it on only when the user asks): `delegator start --review` or `delegator set --review on` has a worker of another vendor review each PR against its brief before it merges (`--review-order after-gate|parallel|before-gate`, `--fix-rounds 3`). `spawn --review` reviews one task. Changes requested go to the implementer, who fixes and reports again; you need do nothing (`[review-requested]`, `[review-changes]`, `[review-approved]` are quiet). `[review-stuck]`: the fix rounds are used up; read `hauptling review show <agent>`, then reply to the worker with what to do, `hauptling merge <agent>` to merge it as it is, or kill it. Reviewers (`Review: …` tasks) count toward `--max`; don't message or kill them.

## Parking, held reports and lifecycle

- `[parked]`: a reported worker gave up its container (its slot is free for the next spawn); the gate and PR go on. Mail to it, a failed gate or CI, or `hauptling restart <agent>` bring it back with its session (`[unparked]` when it runs again). Just `reply` to it as usual: it unparks first.
- `[held]`: you or the user gave a reported worker more to do (reply, mail, restart), so its earlier report won't merge; it gates and merges after its next report. Mail from another worker never holds a merge. "report check: <question>" (admits unfinished work, claims tests it didn't run): a calibrated local check held an auto-merge and asked the worker; it re-checks when the worker reports again. You hear only when it holds twice: look at the report and diff, then `hauptling merge <agent>` (it skips the checks), reply with what to finish, or kill it. `[merged-unread]`: it merged before acting on the mail named (yours, the user's or a worker's); spawn a new task if that still matters.
- `[updated] old → new`: Hauptling itself was updated and its broker is restarting; running workers carry on. If a command fails meanwhile, run it again.
- `hauptling pause <agent>` freezes the container and holds its queued tests; when a queued agent needs that slot, the longest-paused worker is parked (`[parked]` "paused, slot needed by …"), and unpausing queues it first to resume its session. `hauptling unpause <agent>` restores its previous state. `hauptling restart <agent>` replaces a stuck CLI and tries to resume its session. Lifecycle events include `[paused]`, `[resumed]` and `[restarted]`.

## Local workers and vendor availability

- Local workers: `local_<model>_…` run pi on a local model endpoint (`hauptling models` ends with them: tier 0, $0, no usage windows). Easy work (`--mode rule --difficulty easy`, plan and goal tasks with difficulty easy) goes to one first while its endpoint is up, one worker per endpoint; `--vendor local` asks for one by name (refused with the reason when no model qualifies). A local worker that fails, is lost twice, passes `localTurns` turns (80) or fails its gate 3 rounds is killed and its task respawned once on a paid vendor at tier 1 from its branch: `[escalated]` is quiet; it wakes you only if that respawn failed. `hauptling local pause` parks running local workers after ~10 min (they resume on unpause) and escalates them after 30; `hauptling vendor disable local` stops new ones.
- `[renamed]`: a queued agent moved to a vendor with headroom and has a new id and branch. Use the new id (the old one still works).
- `[headroom]`: every vendor is at 80% or more; new spawns stay queued (those without `--vendor`/`--model` start by themselves when one frees up, possibly on another vendor). Tell the user; don't respawn.
- `[use-it]`: a vendor has unused headroom above its reserve (at least one typical task's cost) within ~60 min of a reset and nothing queued will use it; nothing starts by itself, so spawn work if you have any ready.
- `[signin-lost]`: a worker was signed out of its vendor. "restarted with the current sign-in": nothing to do. Otherwise it is blocked until the user signs in again (it restarts by itself then): tell the user; don't respawn.

- agy also runs Claude models on its own plan quota (`--vendor agy --model claude-sonnet-5-5-medium`; see `hauptling models`), separate from the claude vendor's and from agy's Gemini quota: use them when claude is short on headroom. Those workers are named `agy_<model>_…`.
