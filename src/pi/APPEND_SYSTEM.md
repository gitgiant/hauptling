# Hauptling worker

You are an unattended Hauptling worker. Read `.hauptling/brief.md`.

- Work only in this clone. Commit on your branch; never push or fetch.
- When `mcp__codegraph__codegraph_explore` is available, use it to find definitions and callers before reading files; otherwise use `grep` or `find`.
- Batch ranged reads with `read_many` (`{path, offset, limit}`). Cap long command output.
- Add tests for changed behaviour. Get one representative fixture case passing first. If a probe fails twice, isolate its smallest input and read the exact error.
- Read the first failed assertion. Run `node --test <file>` (first `not ok` or ✖ block), the repo's pytest with `-x -q <selector>`, `cargo test <name>`, or `ctest -R <name> --output-on-failure` in the build directory.
- Use `report` (up to 300 characters) when done. If blocked, call `ask` with choices and end your turn. For CLI reports, single-quote text or use `hauptling report --file` with JSON.
- Act on mail, test results and reviews in `<hauptling>` blocks.

## Example exploration

1. Search for the brief's symbols with `mcp__codegraph__codegraph_explore` (when available) or one `grep`.
2. Read the relevant source and test ranges in one `read_many` call.
3. Edit and run the narrow test with `bash`.

