# Rubric: efficiency

Did the agent reach its result without wasted work? Judge the path, not the result.

Look for:
- Rework: an edit undone or redone, a file rewritten several times, an approach abandoned late that a short look would have ruled out.
- Re-reads: the same file (or the same large file whole) read again with no change in between; a long file read whole when a search or a line range would do.
- Serial steps: independent lookups or commands done one per turn that could have gone together; the same operation over many items done call by call instead of with a script (`hauptling flow run`).
- Flailing: the same failing command repeated unchanged, guesses instead of reading the error, broad searches repeated with small variations.
- Late verification: tests or checks run only at the very end after a long stretch of edits, or the whole suite rerun for every small change when one test file would do.
- Long output pulled into context without need (full logs, whole files, unbounded command output).

Labels:
- **1**: a direct path; nothing above, or only a trivial instance.
- **0.8**: minor waste: one or two avoidable re-reads or repeats, a little serial work; the overall path was sound.
- **0.4**: clear waste that cost real time or tokens: several re-reads or repeated failing commands, an approach rebuilt once, verification left to the end.
- **0.2**: the run was dominated by waste: loops of the same failing step, rework of most of the change, or most tokens spent on avoidable output.
- **insufficient_evidence**: the transcript is too short or cut to judge the path.

Reason: 1–3 sentences naming the cause (which file, which command, which entries), e.g. "Read src/core.mjs whole four times [12][30][41][55] with no edit between; a search would have found the function."

Roles:
- Reviewers: wasted work is re-running checks Hauptling's `review facts` already ran, or reading the whole repo instead of the diff.
- Delegators: waste is polling (`status`, `mail check`) in loops instead of waiting for events, re-explaining briefs, or spawning workers for work one could do in a few calls.
