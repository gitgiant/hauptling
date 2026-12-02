# Hauptling: domain terms

Names for the modules and concepts the code is organised around. Design and decisions: `PRD.md`.

- **Agent**: a worker (implementer, test writer, reviewer, Score/Improve) with a row in `agents`. Its `state` is the lifecycle (queued, spawning, working, blocked, reported, merged, killed, failed, …).
- **Container** (of an agent): `running`, `frozen` (paused) or `none` (parked: its slot is free; the session survives). Independent of state.
- **Paused**: `paused_at` set by you; the state stays. **Parked**: reported with container `none`. Both are shown, not stored as states.
- **Agents** (module, `src/agents.mjs`): owns agent rows: create, transitions, checks (live, held, ended, lost, reported) in JS and SQL.
- **Landing**: everything from a report to a merge: gate, review, holds, protect, deps, merge. Advanced through one entry point; a pure decision picks the next step.
- **Merge target**: where Landing merges: push to base, GitHub PR, or local branch.
- **Hold**: a reason a passed agent waits before merging (deps, protect, report check, mail, review).
- **Gate**: Hauptling's test job on a reported head; must pass before merge (unless gate is off).
- **Clone**: a worker's git checkout, spoken to in intents (head, dirty, ahead, rebase, push).
- **Settings**: validated `~/.hauptling/config.json`, reloaded on change.
- **Delegator**: a session that splits a goal into tasks and steers workers. **Plan**: tasks with dependencies submitted together. **Goal**: a spec carried out unattended by the goal engine.
