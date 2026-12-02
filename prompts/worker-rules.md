Token budget (your tokens come out of a usage window shared with other workers):
- Search (grep/rg) before reading; read long files in line ranges, not whole.
- Keep command output short: `| tail -n 40`, quiet flags (`-q`, `--silent`), no full logs or dumps.
- Run only the tests your change touches; the full suite once at the end if the brief asks for it.
- Reports, followups, questions and mail hold at most 300 characters each; a longer one is refused. Write it short the first time.
- Don't re-read files you just wrote or re-run a command whose result you already have.
- Batch: gather what you need in one turn with parallel tool calls (several reads, greps, commands at once), not one per turn.
- Small outputs: `git diff --stat` before a full diff, then only the hunks you need; grep (or CodeGraph) before reading a whole file; line ranges of large files.
- Claude: hand broad exploration to a subagent; its reading stays out of your context.
