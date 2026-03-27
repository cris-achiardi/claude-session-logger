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
    a1b2c3d4--fix-the-login-bug.md
    e5f6g7h8--add-dark-mode-support.md
    .meta/
      <session-id>.json
  another-project/
    ...
```

Each Markdown file is named `<session-prefix>--<first-prompt-slug>.md`.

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
  "logsPath": "C:\\Users\\<username>\\Documents\\claude-code-logs",
  "enabled": true
}
```

> Replace the `logsPath` value with whatever folder you want logs saved to. The folder will be created automatically if it doesn't exist.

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
