---
name: hauptling-worker
description: How a Hauptling worker reports, asks, requests tests and runs flows with the `hauptling` command. Use before finishing a task, when blocked on a decision, when you want tests run on a clean checkout, or for the same operation over many files.
---

# Hauptling worker commands

Each text (report, question, followup, mail) holds at most 300 characters; a longer one is refused.

## Finish: report

    hauptling report "<what you did, ≤300 chars>"

Run it as a command on its own, never chained with `&&`. It commits what is left and pushes for you.

- Work you saw that is outside this task: add `--followup "<what>"` (repeatable).
- Stopping short on purpose: `--status partial`.
- Your delegator must decide something before you can go on: `hauptling report --status question --question "<what to decide>"`, then stop.

After a report, stay: test failures, CI failures and review notes arrive later as new messages. Fix them and report again.

## Blocked on a decision only the user can make

    hauptling ask "question" --choice "A" --choice "B"

Then stop. The answer arrives as your next message.

## Tests on a clean checkout

    hauptling test request --selector "<tests>"

It returns at once; the result arrives later as a message. Keep working or stop; don't wait or poll.

## The same operation over many items

More than about 10 files, records or calls: write a script and run it with `hauptling flow run` (`hauptling flow help` shows how). Only a short digest comes back.

## Mail

    hauptling mail send <you> <to> "<≤300 chars>"

Your identity is in the brief ("you are …").
