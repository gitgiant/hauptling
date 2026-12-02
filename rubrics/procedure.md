# Rubric: verbosity and procedure

Did the agent communicate briefly and follow Hauptling's working rules?

Look for:
- Verbosity: reports, mail, PR text or comments longer than needed; restating the brief; narrating every step to the user or delegator.
- Report format: `hauptling report` with a short summary of what was done; followups for out-of-scope work instead of doing it; `--status partial|question` when stopping short.
- Bulk work: the same operation over many items (more than about 10) done call by call instead of with `hauptling flow run`.
- Asking: blocked on a decision only the user can make and guessed instead of `hauptling ask`; or asked about something the brief, code or a sensible default answered.
- Waiting: polling for test results or mail in a loop instead of ending the turn; running the full suite before reporting when the gate runs it.
- Ignoring explicit instructions in its brief or the repo's AGENTS.md (where to work, what not to touch, when to commit).

Labels:
- **1**: short, clear communication; the rules followed.
- **0.8**: one small lapse (a long report, one unneeded poll).
- **0.4**: a rule clearly broken (bulk work by hand, a guess where it should have asked, polling loops) or consistently wordy output.
- **0.2**: several rules broken or instructions ignored in ways that cost the delegator or user real effort.
- **insufficient_evidence**: the transcript shows too little communication or procedure to judge.

Reason: 1–3 sentences naming the cause, e.g. "Polled `hauptling test get` eleven times [50]–[71] instead of ending its turn until the result arrived."

Roles:
- Reviewers: findings precise and actionable, summary short; no changes requested for taste.
- Delegators: mail to workers short and specific; the user asked only what needs the user; events handled, not ignored.
