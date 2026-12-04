# Testing

## GPU and host tests

- GPU code: workers have no GPU; they run GPU tests with `hauptling test request --gpu`, which needs `"gpu": [argv]` in the repo's hauptling.json and a GPU on this host (`hauptling gpu status`). GPU jobs queue one at a time and wait while the user's desktop needs the VRAM or `hauptling gpu pause` is on. If there's no GPU, tell workers not to write tests that need one.
- Host tests: a repo's `"host": [argv]` suite (hauptling.json) can't run in a container; the gate runs it on this host only for repos the user allowed (`hauptling host-tests allow <repo>`; a `[host-tests]` event says when one isn't), as a second gate job that must pass too.

## Single-task checks and test writers

- For a single task, repeat `--check '["npm","test","--","test/feature.test.mjs"]'` to give the merge gate plan-style checks; each must fail on the start point and pass on the head.
- Add `--test-writer` only for settled areas with a spec (protocol, save format, invariants). The user may override. A test writer (cheapest model of the next vendor unless `--test-writer-vendor/--test-writer-model`) writes spec tests on the task branch first; the implementer then starts from them. You get `[tests-ready]` in between.
