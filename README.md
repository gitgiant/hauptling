# hauptling

![Hauptling pixel-art captain](web/dashboard/hauptling-256.png)

Delegates coding tasks to Claude, Codex and agy (Antigravity CLI) workers. Design: [PRD.md](PRD.md). Phase 1 (local first, workers in WSL) is implemented.

## Install

Runs on a Linux host: Ubuntu, or WSL on Windows (Windows is just an Ubuntu host here).

```sh
git clone https://github.com/gitgiant/hauptling && cd hauptling
./install.sh          # Windows: install.cmd, which runs install.sh inside WSL
```

`install.sh` installs Node 22 if needed, then each CLI in `--vendors` (default all three) that Linux doesn't have yet (official installers, into `~/.local/bin`, no sudo; a Windows CLI seen under `/mnt/` doesn't count), and runs `hauptling setup`, which does everything and is safe to rerun:

1. `/delegator` skill for Claude, Codex and agy; your git identity (copied from Windows git on WSL if missing).
2. Claude CLI mod ([claude-mod/](claude-mod/README.md): the delegator's agents inside Claude Code), if `claude` is installed and has mods: this checkout is added as a folder marketplace and `hauptling@hauptling` installed from it.
3. Host (asks for sudo once): git, gh, Docker Engine (started at WSL boot / by systemd), hauptling on PATH.
4. Worker image `hauptling-worker` (first build takes a few minutes), internal network `hauptling-int`, egress proxy `hauptling-egress`.
5. Broker restart.
6. Sign-in: asks, slot by slot, for every vendor without credentials (stored in `~/.hauptling/slots/<slot>/`, kept across containers).
7. `hauptling doctor`.

Options: `--slots N`, `--vendors claude,codex`, `--no-login`, `--no-host`, `--no-mod`. Also `gh auth login` once for GitHub repos.

The mod is read from the checkout: after an update, run `/reload-plugins` in an open Claude session. Moved the checkout? Rerun setup. Turn the mod off with `claude plugin disable hauptling@hauptling` (setup leaves it off; `enable` turns it back on). It does not load while Claude Code settings set `disableAllHooks`, `allowManagedHooksOnly` or `allowManagedModsOnly`; setup says so. For a Claude on Windows, run the `claude plugin install …` command that setup prints in WSL.

Test jobs run one per repo by default, up to 3 on the host (`testConcurrency` in `~/.hauptling/config.json`). A repo whose suite is safe to run in parallel can set `"testConcurrency": N` in its `hauptling.json` (read from the base branch).

The container merge gate runs the full suite by default. To opt into JavaScript import-graph selection, add `"gateSelect": { "roots": ["src", "test"], "fullOn": ["package.json", "test/fixtures/"] }` to `hauptling.json` on the base branch. Use repo-relative directories in `roots` and files or directory prefixes ending in `/` in `fullOn`. The test command uses `{selector}` to accept the selected test files. The legacy host setting `gateFullOn` is ignored.

Run `hauptling repo check R [--base B] [--timeout S]` before delegating to check a GitHub `owner/name` or a local Git repo. The broker checks out the default branch or the requested branch or tag in a scratch clone and honors its `hauptling.Dockerfile`. The command shows the detected config, its source, and the image's tool versions before install. It then runs one test file when the runner can select it, or the configured test command with a default timeout of 600 seconds.

The check prints the first failure, any hosts blocked by the egress proxy during the run, and a suggested `hauptling.json`. While the proxy logs lack container attribution, the time window can include traffic from other containers. If a needed toolchain is missing, the check gives the relevant template path under `docs/templates/`. It leaves the original repo untouched and exits with status 1 on failure.

Workers run in a fresh container per task. The base image includes CMake, Ninja, Clang, pkg-config, uv and Poetry. For Rust, copy [the Rust template](docs/templates/hauptling.Dockerfile.rust) to `hauptling.Dockerfile` at your repo root. It uses the base's Cargo and rustc when both are present. Otherwise it installs stable Rust with the minimal profile, Clippy and rustfmt.

To cache Cargo registry and git downloads between test jobs, set `"install": ["cargo", "fetch"]` in your `hauptling.json`. Cached jobs set `CARGO_HOME=/deps/cargo` and `UV_CACHE_DIR=/deps/uv` on the per-repo download mount. The Rust toolchain stays in the image.

Containers reach only hosts in `~/.hauptling/egress/allow.txt` (blocked attempts: `~/.hauptling/egress/egress.log`). To update hauptling, use "Check for update" in the dashboard's ⋯ menu or `hauptling update` (on each satellite too): it fast-forwards the checkout to `origin/main`, rebuilds the image if needed and restarts the broker. After updating by hand, run `hauptling image` (also done by setup) and `hauptling broker restart`.

Then start Claude, Codex or agy in that Linux shell and run `/delegator`.

Or run `hauptling delegator run --repo <path|owner/name> [--cli claude|codex|agy]` (or the dashboard's "New delegator"): the CLI runs in Hauptling's tmux, so the dashboard shows its terminal and can type into it.

## Pieces

- `bin/hauptling.mjs` — CLI (`hauptling help`).
- `src/server.mjs`, `src/core.mjs` — broker: sole owner of `~/.hauptling/hauptling.db`, HTTP on 127.0.0.1, per-agent tokens, answer page for questions.
- `src/hub.mjs`, `src/satellite.mjs` — several hosts (PRD "Several hosts"): the hub's `/hub/*` endpoints for satellites, and a satellite broker's outbound link (`hauptling hub token`, `hauptling satellite join|list|revoke`).
- `src/delegators.mjs` — delegator CLIs in the host tmux (`delegator run`, the dashboard's "New delegator" and its terminal).
- `src/docker.mjs` — worker containers: image build, per-slot credentials, internal network, tmux inside, test-job containers.
- `src/egress.mjs` — egress proxy (allowlist) and broker relay, run in the `hauptling-egress` container.
- `src/platform/` — host seam (notifications).
- `src/mail.mjs` — machine-wide mailbox (ported from nullpunkt).
- `src/vendors.mjs` — user-level hooks and trust for each vendor, hook I/O formats.
- `src/dashboard.mjs`, `src/dbquery.mjs`, `web/dashboard/` — the dashboard (`hauptling dashboard`): live board over SSE, agent terminal/diff/events, actions, Usage tab (accounts, sign-in, spend), read-only SQLite explorer. Served by the broker on 127.0.0.1 only.
- `src/terminal.mjs` — web terminal sessions without a pty: `tmux capture-pane -e` frames, `send-keys` input (off by default, 10 min idle timeout); vendor sign-ins run in host tmux.
- `src/keys.mjs` — optional API keys (`hauptling key set|budget|up-to|rm|list`): one key per vendor for every slot instead of per-slot sign-ins; billed per token; optional monthly budget and model-tier ceiling (`--up-to`).
- `src/usage.mjs` — usage normalizers: Claude/agy status line (`hauptling usage <vendor>`), Codex session logs.
- `src/runner.mjs`, `src/detect.mjs`, `src/junit.mjs` — deterministic test jobs (inside a test container; GPU jobs get `--gpus all`, see `hauptling gpu status|pause|resume`); or `src/host-runner.mjs`: `hauptling runner --gpu` on the host, with `"gpuRunner": "host"` in config.json).
- `src/github.mjs` — PRs and merges via the host `gh` login.
- `models.json` — shipped defaults; override in `~/.hauptling/models.json`.

## Local models

A llama.cpp router on the tailnet serves as a free model source. Register endpoints with `hauptling local add <name> <url>`; manage them with `hauptling local list|test|pause|unpause`. `hauptling models` lists what's available. Tier 0 (cost $0): easy tasks may run as pi workers on a local model. Separately, the broker routes triage verdicts, transcript summaries, flow decisions and failure digests through local models, with deterministic fallbacks when the endpoint is down or paused.

Tests: `npm test`.
