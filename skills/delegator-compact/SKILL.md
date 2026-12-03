---
name: delegator-compact
description: Hand a Hauptling delegator off and compact its own conversation in place, so the next turn resumes from the handoff note. Use on "compact", "hand off and compact", or `[handoff-due]` when the user is away.
---

# Delegator compact

Use this when you are a delegator and your conversation should shrink now, not after the user restarts the CLI.

1. **Write the note.** Save it to a file, then `hauptling handoff --delegator <id> --file <note>`. Put in the note: decisions made and why, the next steps, what the user owes, and rules you picked up this session. Leave out what the broker already prints (agents, merges, plan progress) and infra chatter. Keep the note under 30 lines and 2500 characters; `handoff` warns when it is longer.
2. **Call `hauptling_compact`** with `instructions`: short, one paragraph. Include the delegator id, "run `hauptling resume --delegator <id>` first and read the note", which background shells or waits to restart, and standing rules (never reply to a reported worker, merge chores). Don't repeat the note here.

The tool answers "Compacting after this turn." It compacts when your turn ends, then submits `resume` as the user's prompt so the next turn runs `hauptling resume`. End your turn after the call.

**Fallback:** if `hauptling_compact` is not among your tools (the Hauptling mod is off), don't invent a substitute. Print one line for the user to paste: `/compact <the same instructions, on one line>`, and say the handoff note is written.
