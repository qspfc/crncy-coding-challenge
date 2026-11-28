#!/bin/sh
# Copies the local session logs of this project into ai-sessions/raw/.
# Run it from anywhere inside the repository, as often as you like (it overwrites its own copies).
set -u

root=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "Run this inside the repository." >&2; exit 1; }
out="$root/ai-sessions/raw"
mkdir -p "$out/claude-code" "$out/codex" || exit 1
n=0

# Claude Code: ~/.claude/projects/<project folder>/<session>.jsonl, where the folder name is the
# project path with every character that is not a letter or digit replaced by "-".
cdir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/$(printf '%s' "$root" | sed 's/[^A-Za-z0-9]/-/g')"
if [ -d "$cdir" ]; then
  for f in "$cdir"/*.jsonl; do
    [ -f "$f" ] || continue
    cp "$f" "$out/claude-code/" && n=$((n + 1))
  done
  for d in "$cdir"/*/subagents; do
    [ -d "$d" ] || continue
    s=$(basename "$(dirname "$d")")
    mkdir -p "$out/claude-code/$s" && cp -R "$d" "$out/claude-code/$s/" && n=$((n + 1))
  done
fi

# Codex CLI: $CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl (CODEX_HOME defaults to ~/.codex).
# The first line of each file records the folder the session ran in.
sdir="${CODEX_HOME:-$HOME/.codex}/sessions"
if [ -d "$sdir" ]; then
  find "$sdir" -name 'rollout-*.jsonl' -type f | while IFS= read -r f; do
    if head -n 1 "$f" | grep -qF -e "\"cwd\":\"$root\"" -e "\"cwd\":\"$root/"; then
      cp "$f" "$out/codex/" && echo x
    fi
  done > "$out/.codex-count"
  n=$((n + $(wc -l < "$out/.codex-count")))
  rm -f "$out/.codex-count"
fi

rmdir "$out/claude-code" "$out/codex" 2>/dev/null
echo "Copied $n session item(s) into ai-sessions/raw/."
[ -d "$out" ] && find "$out" -type f | sed "s|^$root/||" | sort

cat <<'TXT'

Other tools do not leave files this script can find. Export them yourself and put the result in
ai-sessions/raw/ (see ai-sessions/README.md):
  - Cursor: use the chat's own export or copy option; check your version.
  - VS Code with Copilot Chat: export the chat as JSON from the chat.
  - ChatGPT: Settings > Data controls > Export data (a ZIP arrives by email).
  - Claude on the web: Settings > Privacy > Export data (a link arrives by email).
  - Anything else: check your tool's export option, or save the conversation as text.

Before you commit: read what was collected and remove any secret (keys, tokens, passwords).
Remove only the secret itself. Do not delete messages or whole sessions.
TXT
