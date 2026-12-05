---
name: hauptling-worker
description: How a Hauptling worker reports, asks, requests tests and runs flows with the `hauptling` command. Use before finishing a task, when blocked on a decision, when you want tests run on a clean checkout, or for the same operation over many files.
---

# Hauptling worker commands

Each text (report, question, followup, mail) holds at most 300 characters; a longer one is refused.

## Finish: report

    hauptling report "<what changed and why, what is left open, ≤300 chars>"

Run it as a command on its own, never chained with `&&`. It commits what is left and pushes for you. The broker adds the rest (the `spent:` line, gate result, PR), so leave out test results, PR links, costs and file lists.

- Work you saw that is outside this task: add `--open "<what, ≤150 chars>"` (repeatable).
- Record decisions and "Unverified live" steps in `.hauptling/decisions.md` or your report. Leave `PRD.md` updates to the delegator.
- Before reporting, write a short "Decisions and why" note (≤ 15 lines: deliberate choices, invariants, tests that matter) to `.hauptling/decisions.md` (read automatically) or pass `--decisions "<note>"` / `--decisions-file <path>`. It goes into the PR description and any fresh fix session.
- `hauptling report` may add a separate metadata commit after your work commit. If you need that commit removed, first inspect both summaries with `git log -2 --oneline`, then request removal through a follow-up `hauptling report --status question --question "Remove the report metadata commit?"`. Do not try to remove it with `git commit --amend` or `git reset`.
- Stopping short on purpose: `--status partial`.
- Your delegator must decide something before you can go on: `hauptling report --status question --question "<what to decide>"`, then stop.

After a report, stay: test failures, CI failures and review notes arrive later as new messages. Fix them and report again.

## Blocked on a decision only the user can make

    hauptling ask "question" --choice "A" --choice "B"

Then stop. The answer arrives as your next message.

## Tests on a clean checkout

Use the repo's test command with a file or selector for a focused run. The merge gate runs the repo's full test suite.

Name the file you changed: a glob or a directory argument (`test/*.test.mjs`, `test/`) is still the repo's full test suite. Never `git push`: only `hauptling report` can push.

When changing a default or shared behaviour, search `test/` for callers of the changed symbol or event kind and run every matching test file before reporting.

    hauptling test request --sha "$(git rev-parse HEAD)" --selector "<tests>"

It returns at once; the result arrives later as a message. Keep working or stop; don't wait or poll.

## Reading a test failure

- When a focused test fails, surface the first failing test with its assertion message instead of piping the log to `tail` or rerunning to see metadata (node:test: `node --test <file> 2>&1 | grep -m1 -A 15 '^not ok'`; with the spec reporter, read the first ✖ block).
- Before rewording generated text (prompts, rules, docs) to satisfy a failing assertion, read the failing assertion and its neighbouring assertions in the test: change only the wording the assertion actually requires.

## Compare a test failure with the base revision

Use the task's base commit SHA. If the task gives only a branch, resolve its common ancestor with your worker branch (for example, `git merge-base HEAD origin/main` for a task based on `main`). A stash only moves uncommitted changes, so an empty stash after a commit leaves your changes in the test run.

```sh
base_sha=$(git merge-base HEAD origin/main) # Use the task's base branch or the known base SHA.
baseline_dir=$(mktemp -d)
git worktree add --detach "$baseline_dir" "$base_sha" && (
  cd "$baseline_dir" && git rev-parse HEAD && <failing-focused-test-command>
)
git worktree remove "$baseline_dir"
```

Replace `<failing-focused-test-command>` with the same focused command that failed on your branch. Call the failure pre-existing only if the same failure reproduces at the base SHA. If you cannot verify the base, say that the baseline is unverified.

## Start with one representative case

For new behavior or a tricky parser/fixture, prove one representative case with a shared fixture or smallest input before expanding the test suite. If the same probe fails repeatedly, isolate its smallest input and inspect the exact error before rewriting.

## The same operation over many items

More than about 10 files, records or calls: write a script and run it with `hauptling flow run` (`hauptling flow help` shows how). Only a short digest comes back.

## Typed questions over many items

`hauptling decide` asks a local decision model a typed question about a text, in milliseconds and with no tokens: a yes/no (`--noul "QUESTION" [--criteria "what yes means"]`), a pick (`--choice "QUESTION" --option NAME=DEFINITION …`) or a level (`--score "QUESTION" --level NAME …`). The state is text, `--file FILE` or stdin; `--each FILE.jsonl` asks once per line. It prints one JSON line per state. Exit 3 or "needs a look" on stderr: no sure answer, so judge that item yourself.

## Mail

    hauptling mail send <you> <to> "<≤300 chars>"

Your identity is in the brief ("you are …").
