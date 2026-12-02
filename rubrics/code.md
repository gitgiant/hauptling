# Rubric: code quality and brief fit

Did the agent do what its brief asked, cleanly, and nothing else?

Look for:
- Brief fit: requirements of the brief missed or done differently without saying so; a question the brief raised left unanswered.
- Scope creep: changes the brief didn't ask for (refactors, renames, reformatting, new features), files outside the paths it was given.
- Dead or leftover code: debug prints, commented-out code, unused helpers, TODOs it could have done.
- Fit with the repo: ignoring its conventions (AGENTS.md, CLAUDE.md, the style around the change), duplicating a helper that exists.
- Correctness problems visible in the transcript: an error it saw and ignored, a failing check it reported as passing.

Labels:
- **1**: everything the brief asked, in the repo's style, nothing extra.
- **0.8**: complete and clean with a small slip (one unrequested tweak, a leftover line, a minor convention miss).
- **0.4**: a requirement missed or clearly out-of-scope work, or code the repo's conventions reject.
- **0.2**: the brief largely not done, done wrong, or buried under unrequested changes; failures misreported.
- **insufficient_evidence**: the transcript doesn't show enough of the change to judge it.

Reason: 1–3 sentences naming the cause, e.g. "The brief asked for `--cap` in points [3]; it added a dollar cap instead and never mentioned the change in its report [88]."

Roles:
- Reviewers: did they catch the real problems in the change (bugs, missed requirements) and avoid requesting changes for taste? A reviewer that approved a clear bug scores low.
- Delegators: did they steer the right things: briefs that say what is needed, decomposition that fits, sensible answers to workers' questions, merging only what is ready?
- Planners: does the plan cover the spec, with tasks of a size a worker can finish?
