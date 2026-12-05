# hauptling-worker: the golden image every task container starts from.
# Build context (assembled by `hauptling image build`): hauptling/ (this package) and agy (binary or stub).
FROM ubuntu:24.04
ARG DEBIAN_FRONTEND=noninteractive
RUN set -eu; \
    set -- ca-certificates curl gnupg git tmux less procps python3 python3-pip python3-venv build-essential ripgrep fd-find; \
    if ! command -v cmake >/dev/null; then set -- "$@" cmake; fi; \
    if ! command -v ninja >/dev/null; then set -- "$@" ninja-build; fi; \
    if ! command -v clang >/dev/null; then set -- "$@" clang; fi; \
    if ! command -v pkg-config >/dev/null; then set -- "$@" pkg-config; fi; \
    apt-get update \
 && apt-get install -y --no-install-recommends "$@" \
 && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
 && apt-get install -y --no-install-recommends nodejs \
 && rm -rf /var/lib/apt/lists/*
ARG UV_VERSION=0.9.13
ARG POETRY_VERSION=2.2.1
ENV UV_CACHE_DIR=/opt/uv-cache
RUN set -eu; \
    if ! command -v uv >/dev/null; then \
        installer=$(mktemp); \
        trap 'rm -f "$installer"' EXIT; \
        curl -fsSL "https://astral.sh/uv/${UV_VERSION}/install.sh" -o "$installer"; \
        UV_UNMANAGED_INSTALL=/usr/local/bin sh "$installer"; \
    fi; \
    if ! command -v poetry >/dev/null; then \
        UV_TOOL_DIR=/opt/uv-tools UV_TOOL_BIN_DIR=/usr/local/bin \
            uv --no-cache tool install --python /usr/bin/python3 "poetry==${POETRY_VERSION}"; \
        chmod -R a+rX /opt/uv-tools; \
    fi; \
    install -d -m 1777 "$UV_CACHE_DIR"
# pi (vendor `local`, PRD "Local models" phase 2) is pinned: its extension API and session format are what
# src/pi/ and src/improve.mjs parsePi were written against. It needs Node >= 22.19 (nodesource's 22.x is newer).
# Package managers pre-provisioned (no download at first use): corepack's pnpm and yarn, cached in a
# COREPACK_HOME every worker uid can read and extend (a repo's pinned `packageManager` version downloads into it).
ENV COREPACK_HOME=/opt/corepack COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable \
 && corepack prepare pnpm@latest --activate \
 && corepack prepare yarn@stable --activate \
 && pnpm --version && yarn --version \
 && chmod -R a+rwX /opt/corepack \
 && npm install -g --no-audit --no-fund @anthropic-ai/claude-code @openai/codex @colbymchenry/codegraph @earendil-works/pi-coding-agent@1.7.0 \
 && pi --version \
 && npm cache clean --force
# Headless Chromium for scripts/dash-preview.mjs --shots. Ubuntu's chromium package is a snap stub, so this takes
# Playwright's chrome-headless-shell into /opt/ms-playwright (system libraries from apt via install-deps), drops the
# playwright package again, and puts the binary on PATH as `chromium`.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN npm install -g --no-audit --no-fund playwright \
 && playwright install --with-deps chromium-headless-shell \
 && npm uninstall -g playwright \
 && npm cache clean --force \
 && rm -rf /var/lib/apt/lists/* /root/.npm \
 && BIN=$(find /opt/ms-playwright -type f \( -name chrome-headless-shell -o -name headless_shell \) | head -n 1) \
 && test -n "$BIN" \
 && ln -s "$BIN" /usr/local/bin/chromium \
 && chmod -R a+rX /opt/ms-playwright
COPY --chmod=0755 agy /usr/local/bin/agy
COPY --chmod=0755 hauptling/scripts/guard-shell /usr/local/bin/guard-shell
RUN ln -sf /usr/local/bin/guard-shell /usr/local/bin/bash \
 && ln -sf /usr/local/bin/guard-shell /usr/local/bin/sh
COPY hauptling /opt/hauptling
RUN chmod 0755 /opt/hauptling/bin/hauptling.mjs \
 && chmod -R a+rX /opt/hauptling \
 && ln -s /opt/hauptling/bin/hauptling.mjs /usr/local/bin/hauptling \
 && node -e "import('/opt/hauptling/src/vendors.mjs').then(m => m.writeManagedFiles())" \
 && git config --system safe.directory '*' \
 && mkdir -p /home/worker /work && chmod 1777 /home/worker /work \
 && ln -s /home/worker/.vendor/gemini /home/worker/.gemini \
 && ln -sf /usr/bin/fdfind /usr/local/bin/fd
# Vendor config lives in the slot's credentials dir, mounted at /home/worker/.vendor.
# GIT_EDITOR: `git rebase --continue` / `commit` would otherwise open an editor that does not exist.
# NODE_OPTIONS: silences only Node's experimental-proxy notice, which led the output of most bash calls.
ENV GIT_EDITOR=true NODE_OPTIONS=--disable-warning=UNDICI-EHPA
ENV CODEGRAPH_TELEMETRY=0 HOME=/home/worker CLAUDE_CONFIG_DIR=/home/worker/.vendor/claude CODEX_HOME=/home/worker/.vendor/codex
WORKDIR /work
