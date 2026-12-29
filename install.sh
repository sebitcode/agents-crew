#!/usr/bin/env bash
# Agents Crew installer shim for Linux, macOS and Git Bash.
# It only finds Node.js, gets the repository and runs scripts/install.mjs.
#   curl -fsSL https://raw.githubusercontent.com/sebitcode/agents-crew/main/install.sh | bash
# Options go after `bash -s --`, for example: | bash -s -- --only claude
# AGENTS_CREW_REF picks a branch or tag (default: main).
set -euo pipefail

# Empty when the script is piped into bash. Read it here: inside a function bash reports another value.
SELF="${BASH_SOURCE:-}"
WORK=""

fail() {
  echo "agents-crew: $*" >&2
  exit 1
}

cleanup() {
  if [ -n "$WORK" ]; then rm -rf "$WORK"; fi
}

main() {
  local dir="" script="" ref="" major="" url="" status=0 re='^[A-Za-z0-9._/-]+$'

  command -v node >/dev/null 2>&1 ||
    fail "Node.js 18 or newer is required. Get it from https://nodejs.org/ or your package manager, then run this again."
  major=$(node -p 'process.versions.node.split(".")[0]' </dev/null)
  [ "$major" -ge 18 ] ||
    fail "Node.js 18 or newer is required, found $major. Get it from https://nodejs.org/ and run this again."

  if [ -n "$SELF" ] && [ -f "$SELF" ]; then
    dir=$(cd "$(dirname "$SELF")" && pwd)
    # Use the neighbour only in a clone of this plugin, never a stranger's scripts/install.mjs.
    if [ -f "$dir/scripts/install.mjs" ] && [ -f "$dir/.claude-plugin/plugin.json" ] &&
      (cd "$dir" && node -e 'process.exit(require("./.claude-plugin/plugin.json").name === "agents-crew" ? 0 : 1)' </dev/null 2>/dev/null); then
      script="$dir/scripts/install.mjs"
    fi
  fi

  if [ -z "$script" ]; then
    ref="${AGENTS_CREW_REF:-main}"
    if ! [[ $ref =~ $re ]] || [[ $ref == *..* ]]; then fail "invalid AGENTS_CREW_REF: $ref"; fi
    command -v tar >/dev/null 2>&1 || fail "tar is required."
    WORK=$(mktemp -d "${TMPDIR:-/tmp}/agents-crew.XXXXXX")
    trap cleanup EXIT
    trap 'exit 130' INT TERM
    url="https://codeload.github.com/sebitcode/agents-crew/tar.gz/$ref"
    if command -v curl >/dev/null 2>&1; then
      curl -fsSL -o "$WORK/source.tar.gz" "$url" </dev/null || fail "download failed: $url"
    elif command -v wget >/dev/null 2>&1; then
      wget -q -O "$WORK/source.tar.gz" "$url" </dev/null || fail "download failed: $url"
    else
      fail "curl or wget is required."
    fi
    mkdir "$WORK/source"
    # Relative paths: GNU tar reads "C:" as a remote host.
    (cd "$WORK" && tar -xzf source.tar.gz -C source --strip-components=1 </dev/null) || fail "could not extract the download."
    script="$WORK/source/scripts/install.mjs"
    [ -f "$script" ] || fail "ref $ref has no scripts/install.mjs."
  fi

  # stdin is this script when piped: keep node away from it.
  node "$script" ${1+"$@"} </dev/null || status=$?
  return "$status"
}

# Braces: a truncated download is a syntax error and runs nothing.
{ main ${1+"$@"}; }
