#!/usr/bin/env bash
# Hauptling installer for a Linux host (Ubuntu, or WSL on Windows via install.cmd). Safe to rerun.
#   ./install.sh [--slots 3] [--vendors claude,codex,agy] [--no-login]
set -euo pipefail
cd "$(dirname "$0")"
need_node() { ! command -v node >/dev/null || ! node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=5)?0:1)'; }
if ! command -v curl >/dev/null; then
  echo "Installing curl (needs sudo)…"
  sudo apt-get update -qq && sudo apt-get install -y -qq ca-certificates curl >/dev/null
fi
if need_node; then
  echo "Installing Node 22 (needs sudo)…"
  sudo apt-get update -qq && sudo apt-get install -y -qq ca-certificates curl gnupg >/dev/null
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - >/dev/null
  sudo apt-get install -y -qq nodejs >/dev/null
  hash -r
fi

# Vendor CLIs (the delegator runs in one; setup copies agy into the worker image). Each official installer puts
# its binary under ~/.local/bin, no sudo. A Windows CLI seen through WSL's PATH (under /mnt/) doesn't count.
vendors=claude,codex,agy
for ((i = 1; i <= $#; i++)); do
  case "${!i}" in
    --vendors) j=$((i + 1)); vendors="${!j:-}" ;;
    --vendors=*) vendors="${!i#--vendors=}" ;;
  esac
done
have() { type -aP "$1" 2>/dev/null | grep -qv '^/mnt/'; }
export PATH="$HOME/.local/bin:$PATH"
declare -A INSTALLER=(
  [claude]='curl -fsSL https://claude.ai/install.sh | bash'
  [codex]='curl -fsSL https://chatgpt.com/codex/install.sh | sh'
  [agy]='curl -fsSL https://antigravity.google/cli/install.sh | bash'
)
for v in ${vendors//,/ }; do
  [[ -n "${INSTALLER[$v]:-}" ]] || continue
  if have "$v"; then continue; fi
  echo "Installing the $v CLI…"
  bash -c "${INSTALLER[$v]}" || echo "  ✗ $v install failed; install it by hand: ${INSTALLER[$v]}"
  hash -r
  have "$v" || echo "  ✗ $v is still not on PATH; open a new shell (or add its bin dir to PATH) and rerun"
done

exec node bin/hauptling.mjs setup "$@"
