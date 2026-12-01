# AI sessions

This folder is where the record of your work with AI goes. Commit it with your code.

## What belongs here

- `prompts.jsonl`: written automatically by the Claude Code hook in `.claude/settings.json`. One
  line per prompt you submit, with a UTC timestamp and the full hook input (your prompt word for
  word, the session id and the folder). Nothing is sent anywhere; the file stays in your repository.
  To turn the hook off, delete `.claude/settings.json`.
- `raw/`: the session transcripts, copied by `scripts/collect-ai-sessions.sh`.
- Anything you export by hand from a tool the script does not cover, also in `raw/`.

`AI_LOG.md` is separate: your agent keeps it at the repository root, as `AGENTS.md` asks. If your tool
does not read `AGENTS.md` (web chat, some IDE modes), write those entries yourself.

## How to collect

From the repository, after each working session and once more before you hand in:

```
sh scripts/collect-ai-sessions.sh
```

It copies what it finds for Claude Code and Codex CLI, and prints the steps for the other tools.

- **Claude Code** keeps transcripts in `~/.claude/projects/<project folder>/` (or under
  `CLAUDE_CONFIG_DIR` if you set it) and deletes them after 30 days by default.
- **Codex CLI** keeps its state under `CODEX_HOME` (default `~/.codex`). The script reads the
  `sessions/` folder there and keeps the sessions that ran in this repository. That folder layout
  is not described in the Codex documentation; it is what recent versions write.
- **Other tools** (Cursor, Copilot Chat, ChatGPT, Claude on the web): save the conversations about
  this challenge in `raw/`, with the tool's export option or by copying each conversation into a text
  file. VS Code can export a chat as JSON. ChatGPT and Claude on the web can also export your account
  data from their settings, but that export holds every conversation you have ever had: if you use
  it, keep only the conversations about this challenge. Where you cannot find an export option, check
  your tool's documentation or copy the conversation into a text file.

If a tool of yours exports nothing, say so in one line at the bottom of this file. If you used little
or no AI, say that there in one line too.

## Keep it honest

- Work on this challenge in its own sessions, and start a fresh session for it, so unrelated work
  stays out of the record. Run the script from this repository only.
- Before committing, read what was collected and remove any secret (keys, tokens, passwords).
  Removing a secret is fine. Removing messages, sessions or files about this challenge is not.
  Running the script again replaces the copies you edited, so check again after your last run.
- The hook only sees prompts typed in Claude Code. The transcripts are the fuller record.
