#!/bin/sh
# Copies the local session logs of this project into ai-sessions/raw/.
# Run it from anywhere inside the repository, as often as you like (it overwrites its own copies).
set -u

root=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "Run this inside the repository." >&2; exit 1; }
out="$root/ai-sessions/raw"
mkdir -p "$out/claude-code" "$out/codex" "$out/other-tools" || exit 1
nc=0
nx=0
no=0
missing=
unread=

# Claude Code: ~/.claude/projects/<project folder>/<session>.jsonl, where the folder name is the
# folder Claude Code was started in, with every character that is not a letter or digit replaced by "-".
cbase="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"
cdir="$cbase/$(printf '%s' "$root" | sed 's/[^A-Za-z0-9]/-/g')"
if [ -d "$cdir" ]; then
  for f in "$cdir"/*.jsonl; do
    [ -f "$f" ] || continue
    cp "$f" "$out/claude-code/" && nc=$((nc + 1))
  done
  for d in "$cdir"/*/subagents; do
    [ -d "$d" ] || continue
    s=$(basename "$(dirname "$d")")
    mkdir -p "$out/claude-code/$s" && cp -R "$d" "$out/claude-code/$s/" && nc=$((nc + 1))
  done
fi
# Sessions started in a subfolder live in a folder whose name starts the same way. A sibling project
# (for example "repo-old") shares that prefix too, so keep a session only if it ran inside this repository.
for f in "$cdir"-*/*.jsonl; do
  [ -f "$f" ] && grep -qF "\"cwd\":\"$root/" "$f" || continue
  cp "$f" "$out/claude-code/" && nc=$((nc + 1))
  d="${f%.jsonl}/subagents"
  if [ -d "$d" ]; then
    s=$(basename "${f%.jsonl}")
    mkdir -p "$out/claude-code/$s" && cp -R "$d" "$out/claude-code/$s/" && nc=$((nc + 1))
  fi
done

# Codex CLI: $CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl (CODEX_HOME defaults to ~/.codex).
# The first line of each file records the folder the session ran in.
sdir="${CODEX_HOME:-$HOME/.codex}/sessions"
if [ -d "$sdir" ]; then
  find "$sdir" -name 'rollout-*.jsonl' -type f | while IFS= read -r f; do
    if head -n 1 "$f" | grep -qF -e "\"cwd\":\"$root\"" -e "\"cwd\":\"$root/"; then
      cp "$f" "$out/codex/" && echo x
    fi
  done > "$out/.codex-count"
  nx=$(($(wc -l < "$out/.codex-count")))
  rm -f "$out/.codex-count"
fi

# Other tools that run the prompt hook (Cursor, the Devin CLI) may pass the path of their transcript to
# it: copy every transcript prompts.jsonl points to, except Claude Code's, already copied above. Each
# copy is named after a checksum of its path, so two transcripts with the same file name both survive.
plog="$root/ai-sessions/prompts.jsonl"
if [ -f "$plog" ]; then
  # "<line> <path as written in JSON>", one per distinct path, with the line of prompts.jsonl it came from.
  grep -n '"transcript_path"' "$plog" |
    sed -n 's/^\([0-9]*\):.*"transcript_path"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1 \2/p' |
    sort -u -k2 | while IFS=' ' read -r n raw; do
    # The script decodes only "\\" and "\/". Any other JSON escape (\u00e7, \t, or \" which also cuts
    # the path short) means the path cannot be read here. Checked on the raw text with those two removed,
    # so C:\\Users\\u1234 is a folder, not an escape.
    case "$(printf '%s' "$raw" | sed -e 's/\\\\//g' -e 's|\\/||g')" in
      *\\*) printf 'unread line %s: %s\n' "$n" "$raw"; continue ;;
    esac
    f=$(printf '%s' "$raw" | sed -e 's|\\/|/|g' -e 's|\\\\|\\|g')
    command -v cygpath >/dev/null 2>&1 && f=$(cygpath -u "$f")
    case "$f" in "$cbase"/*) continue ;; esac
    if [ -f "$f" ]; then
      cp "$f" "$out/other-tools/$(printf '%s' "$f" | cksum | cut -d ' ' -f 1)-$(basename "$f")" && printf 'x %s\n' "$f"
    else
      printf 'missing %s\n' "$f"
    fi
  done > "$out/.other-list"
  no=$(sed -n 's/^x //p' "$out/.other-list" | sort -u | wc -l | tr -d ' ')
  missing=$(sed -n 's/^missing //p' "$out/.other-list")
  unread=$(sed -n 's/^unread //p' "$out/.other-list")
  rm -f "$out/.other-list"
fi

rmdir "$out/claude-code" "$out/codex" "$out/other-tools" 2>/dev/null
echo "Copied $((nc + nx + no)) session item(s) into ai-sessions/raw/."
[ -d "$out" ] && find "$out" -type f | sed "s|^$root/||" | sort
if [ "$nc" -eq 0 ] && [ -d "$cbase" ]; then
  echo "No Claude Code session of this repository was found in $cbase."
  echo "If you used Claude Code here, copy this project's sessions into ai-sessions/raw/ by hand."
fi
if [ -n "$missing" ]; then
  echo "prompts.jsonl points to transcripts that are no longer on this machine (copy them by hand if"
  echo "they held this challenge, or say in ai-sessions/README.md that they are gone):"
  printf '%s\n' "$missing" | sed 's/^/  /'
fi
if [ -n "$unread" ]; then
  echo "prompts.jsonl names transcripts in a form this script cannot read (escaped characters in the"
  echo "path; the line of prompts.jsonl is given). They may still be on this machine: copy them into"
  echo "ai-sessions/raw/ by hand:"
  printf '%s\n' "$unread" | sed 's/^/  /'
fi
if [ "$nx" -eq 0 ] && [ -d "$sdir" ]; then
  echo "No Codex CLI session of this repository was found in $sdir."
  echo "If you used Codex CLI here, copy this project's sessions into ai-sessions/raw/ by hand."
fi

cat <<'TXT'

For other tools, save the conversations about this challenge yourself and put them in
ai-sessions/raw/ (see ai-sessions/README.md):
  - Cursor: if raw/other-tools/ above holds no transcript of yours, share or copy each chat about
    this challenge into a text file.
  - Devin (Desktop, formerly Windsurf, or the CLI): it has no export; copy each conversation into a
    text file.
  - VS Code with Copilot Chat: export the chat as JSON from the chat.
  - ChatGPT or Claude on the web: copy each conversation about this challenge into a text file.
    The account export (ChatGPT: Settings > Data controls > Export data; Claude: Settings > Privacy >
    Export data) holds every conversation you ever had: if you use it, keep only the ones about this challenge.
  - Anything else: check your tool's export option, or save the conversation as text.

Before you commit: read what was collected and remove any secret (keys, tokens, passwords). You may
also remove personal data (names, e-mail addresses, local paths). Do not delete messages or sessions
about this challenge.
Running this script again replaces your edited copies, so remove secrets again after each run.
TXT
