# Test audit

## Totals

| Measure | Result |
|---|---:|
| Test files | 104 |
| Top-level tests (`test(...)`) | 1,013 |
| Full suite | 1,070 tests passed, 0 failed, 138.7 s elapsed on this WSL2 host (Node 22.23.5) |
| Per-file timing pass | 158.4 s summed; files run serially in separate Node processes, so includes repeated startup/fixture cost |
| Gate baseline | PRD reports 3m20 median / 5m20 p90 across 182 gates in the prior two days; 29 failed, 11 cancelled |

Per-file timings are from `node --test --test-reporter=spec <file>` with reported test durations summed; test counts are top-level declarations. Imports list direct relative imports from `src/`, `web/`, `bin/`, or `scripts/`; helper imports and indirect modules are omitted. `indirect/CLI/system` means behavior is exercised via subprocess or source parsing. Timing noise and serial standalone setup mean these values rank costs, not a guaranteed gate saving.

## Per-file inventory

| Test file | Runtime | Tests | Direct source modules imported/exercised |
|---|---:|---:|---|
| test/hosts.test.mjs | 30543 ms | 31 | src/db.mjs, src/core.mjs, src/settings.mjs, src/hub.mjs, src/satellite.mjs, src/server.mjs, src/dashboard.mjs, src/terminal.mjs, src/keys.mjs, src/models.mjs, src/agents.mjs |
| test/park.test.mjs | 17188 ms | 31 | src/db.mjs, src/core.mjs, src/settings.mjs, src/dashboard.mjs, src/keys.mjs, src/models.mjs, src/agents.mjs |
| test/broker-busy.test.mjs | 13107 ms | 7 | indirect/CLI/system |
| test/core.test.mjs | 12564 ms | 41 | src/db.mjs, src/core.mjs, src/settings.mjs, src/keys.mjs, src/models.mjs, src/agents.mjs |
| test/dashboard.test.mjs | 9801 ms | 22 | src/db.mjs, src/core.mjs, src/keys.mjs, src/dashboard.mjs, src/models.mjs |
| test/local-workers.test.mjs | 8936 ms | 30 | src/db.mjs, src/core.mjs, src/settings.mjs, src/local.mjs, src/keys.mjs, src/models.mjs, src/pi/worker.mjs, src/agents.mjs |
| test/fix-rounds.test.mjs | 8149 ms | 14 | src/db.mjs, src/core.mjs, src/settings.mjs, src/keys.mjs, src/models.mjs, src/agents.mjs, src/improve.mjs, src/fixround.mjs |
| test/broker-restart.test.mjs | 7663 ms | 7 | indirect/CLI/system |
| test/broker-uses.test.mjs | 7553 ms | 19 | src/db.mjs, src/core.mjs, src/keys.mjs, src/models.mjs, src/decisions.mjs, src/broker-decisions.mjs, src/judge.mjs, src/rules.mjs, src/core.mjs |
| test/goals.test.mjs | 7392 ms | 22 | src/cliargs.mjs, src/models.mjs, src/goals.mjs, src/agents.mjs, src/x.mjs |
| test/reconcile.test.mjs | 7386 ms | 19 | src/db.mjs, src/core.mjs, src/reconcile.mjs, src/keys.mjs, src/models.mjs, src/agents.mjs |
| test/plans.test.mjs | 7180 ms | 12 | src/db.mjs, src/core.mjs, src/keys.mjs, src/models.mjs |
| test/review.test.mjs | 7178 ms | 10 | src/db.mjs, src/core.mjs, src/keys.mjs, src/models.mjs |
| test/conflicts.test.mjs | 5885 ms | 9 | src/db.mjs, src/core.mjs, src/keys.mjs, src/models.mjs |
| test/host-runner.test.mjs | 5161 ms | 10 | src/host-runner.mjs, src/runner.mjs, src/host-runner.mjs |
| test/queue.test.mjs | 5160 ms | 11 | src/db.mjs, src/core.mjs, src/dashboard.mjs, src/keys.mjs, src/models.mjs, web/dashboard/queue.js, src/agents.mjs |
| test/map-leftovers.test.mjs | 4126 ms | 8 | src/db.mjs, src/core.mjs, src/keys.mjs, src/models.mjs, src/agents.mjs |
| test/host-tests.test.mjs | 3842 ms | 11 | src/db.mjs, src/core.mjs, src/settings.mjs, src/keys.mjs, src/models.mjs |
| test/flaky.test.mjs | 3817 ms | 10 | src/db.mjs, src/core.mjs, src/detect.mjs, src/junit.mjs, src/keys.mjs, src/models.mjs |
| test/watch-stuck.test.mjs | 3549 ms | 18 | src/db.mjs, src/core.mjs, src/keys.mjs, src/models.mjs, src/screens.mjs, src/vendors.mjs |
| test/goal-amend-approval.test.mjs | 3286 ms | 9 | src/cliargs.mjs, src/db.mjs |
| test/plan-snapshot.test.mjs | 3213 ms | 10 | src/core.mjs, src/dashboard.mjs, src/db.mjs, src/keys.mjs, src/models.mjs |
| test/blocked-park.test.mjs | 3006 ms | 5 | src/db.mjs, src/core.mjs, src/agents.mjs, src/keys.mjs, src/models.mjs, src/dashboard.mjs, src/screens.mjs |
| test/balance.test.mjs | 2777 ms | 20 | src/db.mjs, src/core.mjs, src/settings.mjs, src/keys.mjs, src/models.mjs, src/docker.mjs, src/cliargs.mjs, src/balance.mjs, src/dashboard.mjs |
| test/goal-notes.test.mjs | 2763 ms | 7 | src/db.mjs, bin/hauptling.mjs, web/dashboard/goals.js, src/agents.mjs |
| test/map-script.test.mjs | 2537 ms | 6 | src/db.mjs, src/core.mjs, src/keys.mjs, src/models.mjs, src/agents.mjs |
| test/satellite-pause.test.mjs | 2121 ms | 5 | src/db.mjs, src/core.mjs, src/settings.mjs, src/hub.mjs, src/satellite.mjs, src/server.mjs, src/dashboard.mjs, src/keys.mjs, src/models.mjs, src/agents.mjs |
| test/improve-core.test.mjs | 2118 ms | 6 | src/db.mjs, src/core.mjs, src/settings.mjs, src/keys.mjs, src/models.mjs, src/sessions.mjs, src/improve.mjs, src/agents.mjs |
| test/improve-score.test.mjs | 2087 ms | 6 | src/db.mjs, src/core.mjs, src/settings.mjs, src/keys.mjs, src/models.mjs, src/judge.mjs, src/improve.mjs |
| test/protect.test.mjs | 1980 ms | 5 | src/db.mjs, src/core.mjs, src/keys.mjs, src/models.mjs |
| test/test-queue.test.mjs | 1944 ms | 21 | src/db.mjs, src/settings.mjs, src/test-queue.mjs |
| test/usage-refresh.test.mjs | 1869 ms | 12 | src/db.mjs, src/core.mjs, src/keys.mjs, src/dashboard.mjs, src/models.mjs, src/usage-refresh.mjs, src/usage.mjs, src/docker.mjs |
| test/context-rotation.test.mjs | 1807 ms | 6 | src/db.mjs, src/core.mjs, src/settings.mjs, src/keys.mjs, src/models.mjs |
| test/quiet-events.test.mjs | 1769 ms | 4 | src/db.mjs, src/core.mjs, src/keys.mjs, src/models.mjs |
| test/structured-report.test.mjs | 1721 ms | 8 | src/db.mjs, src/core.mjs, src/keys.mjs, src/models.mjs, src/pi/hauptling.mjs, src/server.mjs |
| test/review-briefs.test.mjs | 1684 ms | 8 | src/db.mjs, src/core.mjs, src/settings.mjs, src/keys.mjs, src/models.mjs, src/reviewbrief.mjs, src/improve.mjs |
| test/clone.test.mjs | 1664 ms | 12 | src/clone.mjs |
| test/local-flow.test.mjs | 1611 ms | 11 | src/db.mjs, src/core.mjs, src/flow.mjs, src/decide.mjs, src/digest.mjs, src/local.mjs, src/goals.mjs |
| test/spawn-recover.test.mjs | 1490 ms | 9 | src/db.mjs, src/core.mjs, src/keys.mjs, src/models.mjs |
| test/update.test.mjs | 1456 ms | 11 | src/update.mjs, src/db.mjs, src/core.mjs, src/dashboard.mjs, web/dashboard/update.js |
| test/local.test.mjs | 1303 ms | 17 | src/db.mjs, src/local.mjs, src/models.mjs, src/server.mjs |
| test/plan-review-gaps.test.mjs | 1265 ms | 3 | src/db.mjs, src/core.mjs, src/keys.mjs, src/models.mjs |
| test/rules.test.mjs | 1206 ms | 9 | src/db.mjs, src/core.mjs, src/keys.mjs, src/models.mjs, src/rules.mjs |
| test/api-ceiling.test.mjs | 1190 ms | 10 | indirect/CLI/system |
| test/usage.test.mjs | 1152 ms | 23 | src/db.mjs, src/core.mjs, src/keys.mjs, src/models.mjs, src/usage.mjs |
| test/headroom.test.mjs | 1072 ms | 11 | src/db.mjs, src/core.mjs, src/settings.mjs, src/dashboard.mjs, src/keys.mjs, src/models.mjs |
| test/map-tasks.test.mjs | 1007 ms | 7 | src/db.mjs, src/core.mjs, src/keys.mjs, src/models.mjs |
| test/local-config.test.mjs | 888 ms | 8 | src/db.mjs, src/local.mjs, src/models.mjs, src/secrets.mjs |
| test/decisions.test.mjs | 874 ms | 10 | src/db.mjs, src/local.mjs, src/decisions.mjs, src/decide.mjs, src/flow.mjs |
| test/questions.test.mjs | 859 ms | 6 | src/agents.mjs, src/db.mjs, src/core.mjs, src/keys.mjs, src/models.mjs |
| test/vendor-disable.test.mjs | 765 ms | 8 | src/db.mjs, src/core.mjs, src/dashboard.mjs, src/keys.mjs, src/models.mjs |
| test/setup-mod.test.mjs | 765 ms | 10 | src/setup.mjs, src/docker.mjs |
| test/hoststats.test.mjs | 723 ms | 6 | src/db.mjs, src/core.mjs, src/hub.mjs, src/satellite.mjs, src/dashboard.mjs, src/server.mjs, src/settings.mjs, src/models.mjs, src/keys.mjs, src/hoststats.mjs |
| test/worker-rotation.test.mjs | 698 ms | 4 | src/db.mjs, src/core.mjs, src/keys.mjs, src/models.mjs |
| test/goal-engine.test.mjs | 682 ms | 13 | src/db.mjs, src/agents.mjs, src/agents.mjs, src/models.mjs, src/settings.mjs, src/goals.mjs, src/balance.mjs, src/core.mjs, src/keys.mjs |
| test/flow.test.mjs | 647 ms | 11 | src/flow.mjs, src/dashboard.mjs |
| test/landing.test.mjs | 595 ms | 18 | src/landing.mjs, src/clone.mjs, src/db.mjs |
| test/egress.test.mjs | 588 ms | 6 | indirect/CLI/system |
| test/plan-backfill-kind.test.mjs | 489 ms | 2 | src/db.mjs, src/core.mjs |
| test/delegator-sessions.test.mjs | 461 ms | 12 | src/db.mjs, src/core.mjs, src/keys.mjs, src/dashboard.mjs, src/models.mjs, src/delegators.mjs, web/dashboard/delegators.js |
| test/images.test.mjs | 457 ms | 4 | src/docker.mjs |
| test/depcache.test.mjs | 398 ms | 5 | src/depcache.mjs, src/detect.mjs, src/runner.mjs |
| test/local-adapters.test.mjs | 396 ms | 8 | src/db.mjs, src/local.mjs, src/local-adapters.mjs, src/server.mjs, src/vendors.mjs |
| test/dashboard-improve.test.mjs | 373 ms | 6 | src/agents.mjs, src/db.mjs, src/dashboard.mjs, src/trends.mjs, web/dashboard/improve.js |
| test/junit.test.mjs | 321 ms | 14 | src/detect.mjs, src/junit.mjs |
| test/dashboard-link.test.mjs | 307 ms | 6 | src/cliargs.mjs, src/dashboard-link.mjs |
| test/recover.test.mjs | 265 ms | 4 | indirect/CLI/system |
| test/db-hygiene.test.mjs | 256 ms | 3 | src/db.mjs, src/util.mjs |
| test/improve-judge.test.mjs | 247 ms | 13 | src/db.mjs, src/models.mjs, src/judge.mjs, bin/hauptling.mjs |
| test/wheel.test.mjs | 236 ms | 7 | src/db.mjs, src/core.mjs, src/docker.mjs, src/keys.mjs, src/models.mjs, web/dashboard/wheel.js, src/agents.mjs |
| test/units.test.mjs | 192 ms | 19 | src/db.mjs, src/mail.mjs, src/util.mjs, src/models.mjs, src/usage.mjs, src/detect.mjs, src/junit.mjs, src/vendors.mjs, src/platform/toast.mjs, src/runner.mjs |
| test/decision-uses.test.mjs | 174 ms | 8 | src/db.mjs, src/decisions.mjs, src/judge.mjs, src/triage.mjs, src/candidates.mjs |
| test/term-channel.test.mjs | 174 ms | 13 | src/terminal.mjs, src/termchannel.mjs |
| test/broker-lock.test.mjs | 161 ms | 6 | indirect/CLI/system |
| test/agents.test.mjs | 145 ms | 10 | src/db.mjs, src/agents.mjs |
| test/test-mod.test.mjs | 136 ms | 1 | indirect/CLI/system |
| test/improve-store.test.mjs | 81 ms | 5 | src/db.mjs, src/improve.mjs |
| test/docker.test.mjs | 59 ms | 8 | indirect/CLI/system |
| test/local-jobs.test.mjs | 53 ms | 5 | src/db.mjs, src/local.mjs, src/judge.mjs, src/triage.mjs, web/dashboard/improve.js |
| test/sessions.test.mjs | 50 ms | 3 | src/sessions.mjs |
| test/pi-worker.test.mjs | 48 ms | 20 | src/vendors.mjs, src/pi/worker.mjs, src/pi/hauptling.mjs, src/pi/context-guard.mjs, src/pi/brief-context.mjs, src/codegraph.mjs, src/local.mjs, src/sessions.mjs, src/docker.mjs, src/usage.mjs, src/statusline.mjs, src/util.mjs, src/keys.mjs, src/models.mjs |
| test/improve-turns.test.mjs | 36 ms | 6 | src/db.mjs, src/improve.mjs, src/judge.mjs |
| test/local-stats.test.mjs | 35 ms | 2 | src/db.mjs, src/improve.mjs, src/local-stats.mjs |
| test/improve-lints.test.mjs | 12 ms | 7 | src/improve.mjs |
| test/codegraph.test.mjs | 11 ms | 3 | src/codegraph.mjs |
| test/report.test.mjs | 11 ms | 11 | src/report.mjs, web/dashboard/report.js |
| test/improve-parse.test.mjs | 10 ms | 7 | src/improve.mjs |
| test/keys.test.mjs | 10 ms | 5 | indirect/CLI/system |
| test/settings.test.mjs | 8 ms | 7 | src/settings.mjs |
| test/plan-panel.test.mjs | 8 ms | 8 | src/agents.mjs, web/dashboard/plans.js |
| test/taskgraph.test.mjs | 7 ms | 6 | web/dashboard/taskgraph.js, web/dashboard/goals.js, web/dashboard/plans.js |
| test/vendors.test.mjs | 6 ms | 8 | web/dashboard/vendors.js |
| test/term-size.test.mjs | 5 ms | 7 | src/terminal.mjs, src/docker.mjs |
| test/layout.test.mjs | 5 ms | 19 | web/dashboard/layout.js |
| test/deps.test.mjs | 5 ms | 7 | src/docker.mjs, src/vendors.mjs, src/core.mjs |
| test/strip.test.mjs | 4 ms | 6 | web/dashboard/strip.js, src/agents.mjs |
| test/broker-control.test.mjs | 4 ms | 3 | src/broker-control.mjs |
| test/statusline.test.mjs | 4 ms | 4 | src/statusline.mjs |
| test/task-activity.test.mjs | 3 ms | 2 | src/task-activity.mjs |
| test/termkeys.test.mjs | 2 ms | 4 | web/dashboard/termkeys.js, web/dashboard/report.js |
| test/stuck.test.mjs | 2 ms | 2 | web/dashboard/stuck.js |
| test/rebasebrief.test.mjs | 2 ms | 4 | src/rebasebrief.mjs |
| test/facts.test.mjs | 2 ms | 7 | web/dashboard/facts.js |
| test/progress.test.mjs | 2 ms | 2 | src/runner.mjs, web/dashboard/progress.js |

## Redundancy candidates

No exact same-path duplicate was established from names/imports alone. These are conservative review candidates, not proposed immediate deletions; preserve distinct scenarios and failure modes if consolidating.

| Files / tests | Why they may overlap | Proposal |
|---|---|---|
| `test/core.test.mjs` lifecycle/mail/report cases; `test/park.test.mjs` unpark/report/mail cases | Both use `createCore` and shared agent/DB fixtures; parked and unparked report/mail transitions recur across the lifecycle suite. | Compare named assertions; merge only identical state/event sequences into `core.test.mjs` helpers, retain park-specific slot/session/mail-arrival timing cases. |
| `test/map-leftovers.test.mjs`, `test/map-script.test.mjs`, `test/map-tasks.test.mjs` | All cover plan-map continuation through the core/agents path, with overlapping clone/PR fixtures. Script map additionally exercises executable script validation and must remain distinct. | Extract fixture setup; consider merging only exact shared “follow-up on branch / no duplicate leftover” examples into `map-tasks.test.mjs`. Do not cut behavior coverage without assertion-level comparison. |
| `test/host-tests.test.mjs` and `test/test-queue.test.mjs` | Both touch queue admission/report behavior; one is end-to-end host-test routing while the other isolates queue scheduling. | Keep both paths; if exact selector/host eligibility assertions repeat, retain isolated queue test and keep one integration assertion in host-tests. |
| `test/flaky.test.mjs` and `test/junit.test.mjs` | Both parse JUnit/result locations and normalize failed-test identity; JUnit also covers broader parser formats. | Keep parser-format cases; compare only stack-location normalization and zero-test rerun cases, then merge shared fixtures into `junit.test.mjs` if inputs/outputs match. |
| `test/goal-engine.test.mjs`, `test/goals.test.mjs`, `test/goal-notes.test.mjs` | Shared goal/agent concepts; engine tests exercise broker integration, goals tests pure scheduling/CLI, notes tests rendering and persistence. | No deletion indicated; identify exact duplicated deterministic vendor-ranking assertions and keep the broker path in goal-engine. |
| `test/hosts.test.mjs` and `test/satellite-pause.test.mjs` | Both import hub/satellite/core/server/dashboard paths; paused-host behavior is added to the broad satellite test. | Keep end-to-end host coverage; compare only pause/resume message and gate-block assertions, potentially share a fixture while retaining hub↔satellite request coverage. |

Fixtures are mostly purpose-built (`clone-fixture.mjs`, `goal-fakes.mjs`, map fixtures) and intentionally model different surfaces. I found no safe copy-paste fixture deletion without line-level assertion comparison.

## Slow outliers

Standalone timings below are the 15 slowest files from the timing pass. `hosts.test.mjs` specifically takes ~30.5s; listed likely causes were identified from test bodies and setup, not profiler traces.

| Rank | File | Runtime | Likely cost | Cheapest fix to evaluate |
|---:|---|---:|---|---|
| 1 | `test/hosts.test.mjs` | 30.5 s | Many `waitFor` polls plus one 600 ms sleep; hub/satellite HTTP integration and repeated setup. | Reuse setup within a file; replace fixed sleeps with event/predicate waits. |
| 2 | `test/park.test.mjs` | 17.2 s | Many lifecycle cases share clone/core setup and async state transitions; per-case waits accumulate. | Share one prepared in-memory harness and wait on emitted state transitions. |
| 3 | `test/broker-busy.test.mjs` | 13.1 s | Subprocess startup and lock/heartbeat timing. | Inject clock/heartbeat interval where feasible; keep one process-level lock case. |
| 4 | `test/core.test.mjs` | 12.6 s | Broad state-machine and clone fixtures; real Git operations and async settles. | Reuse clones/fixtures and replace fixed settle loops with condition waits. |
| 5 | `test/dashboard.test.mjs` | 9.8 s | Dashboard polling; includes explicit 250 ms delay and several 10–50 ms sleeps. | Share server fixture; await response/event instead of sleeps. |
| 6 | `test/local-workers.test.mjs` | 8.9 s | Core plus local lifecycle; numerous `waitFor` loops for review and handover state changes. | Reuse harness and use event-based waits. |
| 7 | `test/fix-rounds.test.mjs` | 8.1 s | Multi-round usage/report state transitions with delayed callbacks. | Share setup and avoid repeated expensive clone creation. |
| 8 | `test/broker-restart.test.mjs` | 7.7 s | Real subprocess startup and explicit 700, 800 and 1,000 ms sleeps. | Keep one true subprocess case; inject delays or use readiness signals for others. |
| 9 | `test/broker-uses.test.mjs` | 7.6 s | Broker orchestration with async test doubles and settle loops. | Reuse core harness and wait for observable completion. |
| 10 | `test/goals.test.mjs` | 7.4 s | Scheduling/core scenarios and temp directories; no dominant real timer found. | Share fixtures; remove redundant setup, not separate placement paths. |
| 11 | `test/reconcile.test.mjs` | 7.4 s | Reconcile scenarios; much of the fixture is deterministic, without a dominant long sleep. | Call reconcile directly with deterministic clock; avoid repeated polling. |
| 12 | `test/plans.test.mjs` | 7.2 s | Plan/agent orchestration with real temporary Git branches and `waitFor` state loops. | Reuse temp clones and signal-based waits. |
| 13 | `test/review.test.mjs` | 7.2 s | Review lifecycle/PR simulation with core fixture and async progression. | Share harness, reduce repeated synthetic Git setup. |
| 14 | `test/conflicts.test.mjs` | 5.9 s | Real Git rebase/merge conflict work across temporary clones. | Keep one real Git integration case; fixture other resolution combinations at function level. |
| 15 | `test/host-runner.test.mjs` | 5.2 s | Real child commands and explicit 200/300 ms timer behavior. | Inject command runner/clock for unit cases; retain one real child smoke test. |

## Flaky history

The requested `~/.hauptling` database is unavailable in this container. `git log --all --oneline --grep=flak -i` found:

| Commit | Files evidenced by commit title |
|---|---|
| `464abe3` — event text shows rerun selector instead of test IDs | `src/core.mjs`, `test/flaky.test.mjs` |
| `14c1e88` — fix the file selector parsed from stack traces | `src/core.mjs`, `src/junit.mjs`, `test/flaky.test.mjs`, `test/junit.test.mjs` |
| `67fecba` — normalize loc from stack traces, validate selector paths, handle zero-tests rerun | `src/core.mjs`, `src/junit.mjs`, `test/flaky.test.mjs`, `test/junit.test.mjs` |
| `1647074` — deterministic core: flaky test reruns | `bin/hauptling.mjs`, `src/core.mjs`, `src/db.mjs`, `src/docker.mjs`, `test/core.test.mjs`, `test/flaky.test.mjs`, `test/host-tests.test.mjs`, `test/park.test.mjs` |

The broad grep surfaced these four relevant commits. Their changed-file lists are reflected above; this history is commit evidence, not a complete runtime flake database.

## Gate proposals

Savings are estimates against the PRD’s 200 s median gate; actual gate includes container install/start overhead and differs from this host run.

| Proposal | Estimated savings | Risk / validation |
|---|---:|---|
| Enable Node file concurrency (start at `--test-concurrency=4`, then benchmark 2/4/8) | Likely 25–45% wall time if CPU and I/O allow; ~50–90 s median. | Many tests create temp DBs/clones and child processes. Check fixed ports, shared HOME/config, and global files first; Node test files run in separate processes but share host resources. Increase gradually and retain deterministic CI runs. |
| Affected-tests gate from a static import graph, full suite on main/nightly | Potentially 50–80% on narrow PRs; ~100–160 s median average saving if most changes map to small suites. | Dynamic imports, CLI subprocesses, templates/config, migrations and shared core can evade static edges. Maintain explicit broad-test tags for critical shared modules and run full suite on merge/main/nightly. |
| Skip re-gate after clean rebase when base changes touch none of PR files | Saves one full gate on eligible rebases (up to ~200 s each). | Generated files, lock/config dependencies, migrations or semantic interactions can matter without path overlap. Require clean rebase and exact changed-file disjointness; otherwise gate. |
| Remove automatic rerun step | Could save one extra full suite on flaky gate failures; PRD reports 29/182 gates failed, but not how many reruns or transient passes. | A rerun can distinguish flaky infrastructure/tests from deterministic failure and currently supports flaky selector diagnosis. Do not remove until historical rerun value is measured; consider rerun only failed files first. |
| Host-suite scope | No savings on this host by default: `hostSuite()` runs host tests only on the hub and only for repos allowed in `hostTests`; satellites skip them with a note. When enabled, it is queued alongside the container job. | Removing the host suite from the gate saves its own measured runtime for allowed repos, but loses host-only platform coverage. Measure per-repo `test_s` first; retain on main/nightly or gate relevant host/platform changes. |
| Treat reruns as gate flow | No evidence rerun is unconditional: `src/core.mjs` queues one rerun after a failed job, usually selecting failed files; if selector yields zero tests it falls back to whole suite. | Removing it saves a rerun only on failure; failures are 29/182 reports, but rerun outcomes are unavailable. Keep until flaky classification proves low value; selector reruns already reduce cost. |
| Replace `src/test-queue.mjs` path with direct execution | No demonstrated saving; this module admits, schedules, cancels and reports test jobs, while container runner executes tests. | Not a redundant gate step: removing it bypasses shared-host resource limits, queueing, cancellation, and report/gate integration. Optimize queue overhead only if measured. |

This is an audit and proposal only. No tests, test commands, or gate code were changed.
