# Claude Session Logger

A hook-based session logger for [Claude Code](https://docs.anthropic.com/en/docs/claude-code) that automatically saves your conversations as readable Markdown files — organized by project, with turn-by-turn details, token usage, and tool tracking.

## What it does

Every time Claude finishes a response, this script captures the conversation turn and appends it to a Markdown log file. Each log includes:

- **Turn-by-turn conversation** (user prompts + Claude responses)
- **Tools used** per turn (Read, Edit, Bash, etc.)
- **Files touched** per turn
- **Token usage** (input/output per turn)
- **Session metadata** in YAML frontmatter (session ID, project, branch, model, status)
- **Subagent count** tracking
- **Context reset detection** — when plan mode or context clearing creates a new session within 15 minutes, it appends to the existing log instead of creating a new file

### Output structure

Logs are organized by project name:

```
<your-logs-folder>/
  my-project/
    a1b2c3d4--2026-01-15.md
    e5f6g7h8--2026-01-16.md
    .meta/
      <session-id>.json
  another-project/
    ...
```

Each Markdown file is named `<session-prefix>--<start-date>.md` (UTC date). Prompt text is never used in file names.

## Sensitive content

**Logs are plaintext copies of your conversations.** Read this before choosing a logs folder.

- **What is stored:** up to 500 characters of each prompt and of each turn's combined Claude responses, plus tool names, shortened file paths, project and branch names, session IDs, model and token counts. Tool inputs and results are not stored, apart from those file paths. The `.meta/` files hold counters and log paths, not conversation text.
- **Masking is best effort:** common credential formats (private keys, well-known API key prefixes, JWTs, `Authorization` headers using `Bearer`, `Basic` or `Token`, passwords in URLs, `password=...`-style values) are replaced with `[REDACTED]`. Other secrets, such as a password written in a sentence or a short token without its header name, or uncommon quoting such as `Authorization: Bearer "value"`, and personal or client data are **not** detected.
- **Synced or shared folders:** anyone who can read a synced folder (OneDrive, Dropbox, iCloud, and on many machines `Documents`), a shared folder or its backups can read the logs. Use a local, private folder.
- **Git:** do not commit logs. If the folder is inside a repository, add it to `.gitignore`.
- **Permissions:** on macOS and Linux, new log folders are created as `0700` and files as `0600`, and existing project folders and log files are tightened when the logger next writes to them. An existing `logsPath` folder itself is left as it is. On Windows, the folder's own access rules (ACLs) apply.

Upgrading from an earlier version does not rewrite old logs: they keep prompt text in their names and any unmasked secrets. Review or delete them, and on macOS and Linux run `chmod -R go-rwx <your-logs-folder>`.

## Installation

### Prerequisites

- [Node.js](https://nodejs.org/) (v18+)
- [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code)

### Step 1: Copy the script

Copy `session-logger.js` to your Claude scripts folder:

**macOS / Linux:**
```bash
mkdir -p ~/.claude/scripts
cp session-logger.js ~/.claude/scripts/session-logger.js
```

**Windows (Git Bash / WSL):**
```bash
mkdir -p "$USERPROFILE/.claude/scripts"
cp session-logger.js "$USERPROFILE/.claude/scripts/session-logger.js"
```

### Step 2: Create the config file

Create `~/.claude/.session-logger.json` with your desired logs folder path:

**macOS / Linux:**
```json
{
  "logsPath": "/home/<username>/claude-code-logs",
  "enabled": true
}
```

**Windows:**
```json
{
  "logsPath": "C:\\Users\\<username>\\claude-code-logs",
  "enabled": true
}
```

> Replace the `logsPath` value with whatever folder you want logs saved to. The folder will be created automatically if it doesn't exist. Avoid synced or shared folders: see [Sensitive content](#sensitive-content).

### Step 3: Add hooks to Claude Code settings

Edit your Claude Code settings file at `~/.claude/settings.json` and add the hooks below.

**Important:** Use **forward slashes** in all paths, even on Windows. Claude Code uses bash as its shell, and backslashes get interpreted as escape characters.

**macOS / Linux** — use your home path:
```jsonc
{
  "hooks": {
    "Stop": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "node ~/.claude/scripts/session-logger.js"
          }
        ]
      }
    ],
    "SubagentStop": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "node ~/.claude/scripts/session-logger.js --subagent-count"
          }
        ]
      }
    ],
    "SessionEnd": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "node ~/.claude/scripts/session-logger.js --session-end",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

**Windows** — use forward slashes with your full path:
```jsonc
{
  "hooks": {
    "Stop": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "node C:/Users/<username>/.claude/scripts/session-logger.js"
          }
        ]
      }
    ],
    "SubagentStop": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "node C:/Users/<username>/.claude/scripts/session-logger.js --subagent-count"
          }
        ]
      }
    ],
    "SessionEnd": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "node C:/Users/<username>/.claude/scripts/session-logger.js --session-end",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

> Replace `<username>` with your actual username.

### Step 4: Verify

Start a new Claude Code session, send a message, and check your logs folder. You should see a new Markdown file appear.

## Configuration

The config file (`~/.claude/.session-logger.json`) supports:

| Field | Type | Description |
|-------|------|-------------|
| `logsPath` | `string` | Absolute path to the folder where logs will be saved |
| `enabled` | `boolean` | Set to `false` to disable logging without removing hooks |

## How continuation detection works

When you use plan mode or clear context in Claude Code, the CLI starts a new session with a fresh session ID. Without continuation detection, this would create a separate log file.

The logger detects this scenario: if a new session starts in the same project and there's an existing log still marked as `"active"` with its last turn within **15 minutes**, the new turns get appended to that existing log with a `## --- Context reset ---` separator. Turn numbering continues seamlessly.

## Disabling

To temporarily disable without removing hooks, set `enabled` to `false` in `~/.claude/.session-logger.json`:

```json
{
  "logsPath": "...",
  "enabled": false
}
```

## License

MIT
