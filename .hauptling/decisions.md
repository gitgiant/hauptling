## Decisions and why
- Added the rule to the shared worker preamble, with Claude scope stated explicitly.
- The lint only inspects Claude transcripts; Monitor and ScheduleWakeup are Claude tool names.
- Three reads of one `.output`, `.txt`, or `.log` path trigger the polling finding; separate paths do not.
- Repeated Monitor or ScheduleWakeup calls in one run trigger the duplicate-wakeup finding.
- Focused verification: `node --test test/improve-lints.test.mjs`.
