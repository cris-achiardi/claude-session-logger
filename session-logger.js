#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const readline = require("readline");

// --- Config ---
const CONFIG_PATH = path.join(os.homedir(), ".claude", ".session-logger.json");

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    return null;
  }
}

// --- Stdin reading ---
async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// --- JSONL parsing ---
function readJsonlLines(filePath, startLine = 0) {
  const content = fs.readFileSync(filePath, "utf8");
  const lines = content.split("\n").filter((l) => l.trim());
  return lines.slice(startLine).map((line, i) => {
    try {
      return { index: startLine + i, data: JSON.parse(line) };
    } catch {
      return null;
    }
  }).filter(Boolean);
}

// --- Owner-only files (POSIX; on Windows the folder's ACLs apply) ---
// A create mode does not change something that already exists, so tighten that first.
function tighten(target, mode) {
  if (process.platform === "win32") return;
  try {
    fs.chmodSync(target, mode);
  } catch {
    // Not created yet, or the filesystem has no modes
  }
}

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  tighten(dir, 0o700);
}

function writePrivate(filePath, data, { append = false } = {}) {
  tighten(filePath, 0o600);
  fs.writeFileSync(filePath, data, { mode: 0o600, flag: append ? "a" : "w" });
}

// --- Mask common credential formats (best effort) ---
const MASK = "[REDACTED]";
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /\bsk-(?=[\w-]{0,100}\d)[\w-]{16,}/g, // Anthropic, OpenAI
  /\b(?:[srp]k_(?:live|test)|whsec)_\w{10,}/g, // Stripe
  /\b(?:gh[a-z]_|github_pat_|glpat-|npm_|hf_|figd_|sbp_|sb_secret_|lin_api_|GOCSPX-)[\w-]{16,}/g,
  /\bxox[a-z]-[\w-]{10,}|\bxapp-[\w-]{10,}|hooks\.slack\.com\/services\/[\w/]+/g, // Slack
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, // AWS
  /\bAIza[\w-]{30,}|\bya29\.[\w.-]{16,}/g, // Google
  /(?<![\w-])eyJ[\w-]+\.eyJ[\w-]+(?:\.[\w-]*)?/g, // JWT
];
// These keep their first group (the name or URL part) and mask the value.
const SECRET_VALUE_PATTERNS = [
  /(:\/\/[^\s:/@]*:)[^\s/]+(?=@)/g, // scheme://user:password@host
  // Without the header name, skip values that look like an ordinary word.
  /(\b(?:[Bb]earer|[Bb]asic)\s+)(?=\S*(?:\d|[a-z][A-Z]))[\w.~+/=-]{16,}/g,
  /((?:password|passwd|pwd|secret|token|(?:api|access|private|secret)[_-]?key)(?:\\?["'`])?\s*[:=]\s*)(?:\\?"[^"\n]{4,}"|'[^'\n]{4,}'|`[^`\n]{4,}`|[^\s"'`,;]{6,})/gi,
  // After the rule above, which needs the name in: Authorization: Token token="..."
  /(\bAuthorization["'`]?\s*[:=]\s*["'`]?(?:Bearer|Basic|Token)\s+)(?:\w+="[^\s",;(){}]+"|\w+='[^\s',;(){}]+'|[^\s"'`,;]+)/gi,
];

function redact(text) {
  if (!text) return text;
  for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, MASK);
  for (const pattern of SECRET_VALUE_PATTERNS) text = text.replace(pattern, `$1${MASK}`);
  return text;
}

// --- Meta file (tracks processed lines) ---
function metaDir(logsPath, project) {
  return path.join(logsPath, project, ".meta");
}

function metaPath(logsPath, project, sessionId) {
  return path.join(metaDir(logsPath, project), `${sessionId}.json`);
}

function loadMeta(logsPath, project, sessionId) {
  try {
    return JSON.parse(fs.readFileSync(metaPath(logsPath, project, sessionId), "utf8"));
  } catch {
    return { lastLine: 0, turnCount: 0, subagentCount: 0 };
  }
}

function saveMeta(logsPath, project, sessionId, meta) {
  const dir = metaDir(logsPath, project);
  ensurePrivateDir(dir);
  writePrivate(metaPath(logsPath, project, sessionId), JSON.stringify(meta, null, 2));
}

// --- Extract project name from cwd ---
function projectName(cwd) {
  return path.basename(cwd);
}

// --- Detect system/meta content that should be skipped ---
const SYSTEM_XML_TAGS = [
  "<command-name>", "<command-message>", "<command-args>",
  "<local-command-stdout>", "<local-command-caveat>",
  "<system-reminder>",
];

function isSystemMessage(text) {
  if (!text) return false;
  return SYSTEM_XML_TAGS.some((tag) => text.includes(tag));
}

// --- Check if user entry is just tool results (not real user input) ---
function isToolResultOnly(message) {
  if (!message || !Array.isArray(message.content)) return false;
  return message.content.length > 0 &&
    message.content.every((b) => b.type === "tool_result");
}

// --- Extract turns from JSONL entries ---
function extractTurns(entries) {
  const turns = [];
  let current = null;
  const seenUserTexts = new Set();

  for (const { data } of entries) {
    if (data.type === "user") {
      // Skip meta entries, tool-result-only entries, system messages
      if (data.isMeta) continue;
      if (isToolResultOnly(data.message)) continue;

      const userText = extractUserText(data.message);
      if (!userText) continue;
      if (isSystemMessage(userText)) continue;

      // Deduplicate context-management retries (same text = retry)
      if (seenUserTexts.has(userText)) {
        // Replace current turn — keep the latest retry (it has updated context)
        if (current && current.userText === userText) {
          current.assistantTexts = [];
          current.tools = new Set();
          current.files = new Set();
          current.model = null;
          current.timestamp = data.timestamp;
          current.inputTokens = 0;
          current.outputTokens = 0;
          current.cacheReadTokens = 0;
        }
        continue;
      }
      seenUserTexts.add(userText);

      // Start a new turn
      if (current) turns.push(current);
      current = {
        userText,
        assistantTexts: [],
        tools: new Set(),
        files: new Set(),
        model: null,
        timestamp: data.timestamp,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
      };
    } else if (data.type === "assistant" && current) {
      if (data.message?.model) current.model = data.message.model;
      if (data.message?.usage) {
        current.inputTokens += data.message.usage.input_tokens || 0;
        current.outputTokens += data.message.usage.output_tokens || 0;
        current.cacheReadTokens += data.message.usage.cache_read_input_tokens || 0;
      }
      if (Array.isArray(data.message?.content)) {
        for (const block of data.message.content) {
          if (block.type === "text" && block.text) {
            current.assistantTexts.push(block.text);
          } else if (block.type === "tool_use" && block.name) {
            current.tools.add(block.name);
            extractFilesFromToolInput(block, current.files);
          }
        }
      }
    }
  }
  if (current) turns.push(current);
  return turns;
}

function extractUserText(message) {
  if (!message) return null;
  if (typeof message.content === "string") return message.content.trim();
  if (Array.isArray(message.content)) {
    const textParts = message.content
      .filter((b) => typeof b === "string" || b.type === "text")
      .map((b) => (typeof b === "string" ? b : b.text || ""));
    return textParts.join("\n").trim() || null;
  }
  return null;
}

function extractFilesFromToolInput(block, filesSet) {
  if (!block.input) return;
  if (block.input.file_path) filesSet.add(block.input.file_path);
  if (block.input.path) filesSet.add(block.input.path);
  if (block.input.pattern) {
    // Glob patterns aren't exact files, but useful context
  }
  if (block.name === "Bash" && block.input.command) {
    // Extract obvious file paths from commands — keep it simple
    const match = block.input.command.match(/[A-Z]:\\[\w\\.\- ]+/gi);
    if (match) match.forEach((f) => filesSet.add(f));
  }
}

// --- Format time from ISO timestamp ---
function formatTime(isoStr) {
  if (!isoStr) return "??:??";
  const d = new Date(isoStr);
  return d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
}

// --- Truncate text for display ---
function truncate(text, maxLen = 500) {
  if (!text || text.length <= maxLen) return text;
  return text.substring(0, maxLen) + "\n\n*(truncated)*";
}

// --- Build frontmatter ---
function buildFrontmatter(sessionId, project, branch, started, lastTurn, turnCount, subagentCount, model, status) {
  return [
    "---",
    `session_id: "${sessionId}"`,
    `project: "${project}"`,
    `branch: "${branch || "unknown"}"`,
    `started: ${started}`,
    `last_turn: ${lastTurn}`,
    `turn_count: ${turnCount}`,
    `subagent_count: ${subagentCount}`,
    `model: "${model || "unknown"}"`,
    `status: "${status}"`,
    "---",
    "",
  ].join("\n");
}

// --- Format a single turn ---
function formatTurn(turn, turnNumber) {
  const lines = [];
  lines.push(`## Turn ${turnNumber} — ${formatTime(turn.timestamp)}`);
  lines.push("");
  lines.push("**User:**");
  lines.push(truncate(redact(turn.userText))); // redact first: truncating could split a secret
  lines.push("");
  if (turn.assistantTexts.length > 0) {
    lines.push("**Claude:**");
    lines.push(truncate(redact(turn.assistantTexts.join("\n\n"))));
    lines.push("");
  }
  if (turn.tools.size > 0) {
    lines.push(`**Tools:** ${[...turn.tools].join(", ")}`);
  }
  if (turn.files.size > 0) {
    const shortFiles = [...turn.files].map((f) => {
      const parts = f.split(/[/\\]/);
      return parts.length > 2 ? parts.slice(-2).join("/") : f;
    });
    lines.push(`**Files:** ${redact(shortFiles.join(", "))}`);
  }
  if (turn.outputTokens > 0) {
    lines.push(`**Tokens:** ${turn.inputTokens.toLocaleString()} in / ${turn.outputTokens.toLocaleString()} out`);
  }
  lines.push("");
  lines.push("---");
  lines.push("");
  return lines.join("\n");
}

// --- Resolve output markdown path ---
// The name holds no prompt text: file names show up in listings, sync logs and backups.
function mdPath(logsPath, project, sessionId, started) {
  const time = new Date(started).getTime() || Date.now();
  const date = new Date(time).toISOString().substring(0, 10);
  const dir = path.join(logsPath, project);
  ensurePrivateDir(dir);
  return path.join(dir, `${sessionId.substring(0, 8)}--${date}.md`);
}

// --- Main ---
async function main() {
  const config = loadConfig();
  if (!config || !config.enabled) return;

  const flags = new Set(process.argv.slice(2));
  const isSessionEnd = flags.has("--session-end");
  const isSubagentCount = flags.has("--subagent-count");

  let stdinData;
  try {
    stdinData = await readStdin();
  } catch {
    return; // No valid stdin, exit silently
  }

  // Guard against re-entrant Stop hooks
  if (stdinData.stop_hook_active && !isSessionEnd && !isSubagentCount) return;

  const sessionId = stdinData.session_id;
  const transcriptPath = stdinData.transcript_path;
  const cwd = stdinData.cwd || process.cwd();

  if (!sessionId || !transcriptPath) return;
  if (!fs.existsSync(transcriptPath)) return;

  const project = projectName(cwd);
  const logsPath = config.logsPath;
  const meta = loadMeta(logsPath, project, sessionId);

  // --- Helper: find the log file for this session (own or continuation parent) ---
  function resolveLogFile() {
    return findExistingMd(logsPath, project, sessionId)
      || (meta.continuationOf && fs.existsSync(meta.continuationOf) ? meta.continuationOf : null)
      || findContinuationTarget(logsPath, project, sessionId);
  }

  // --- SubagentStop: just increment counter ---
  if (isSubagentCount) {
    meta.subagentCount = (meta.subagentCount || 0) + 1;
    saveMeta(logsPath, project, sessionId, meta);

    const logFile = resolveLogFile();
    if (logFile) {
      updateFrontmatterField(logFile, "subagent_count", meta.subagentCount);
    }
    return;
  }

  // --- SessionEnd: just update status ---
  if (isSessionEnd) {
    const logFile = resolveLogFile();
    if (logFile) {
      updateFrontmatterField(logFile, "status", "completed");
    }
    return;
  }

  // --- Stop hook: process new entries and append ---
  const allEntries = readJsonlLines(transcriptPath, meta.lastLine);
  if (allEntries.length === 0) return;

  const newTurns = extractTurns(allEntries);
  if (newTurns.length === 0 && meta.turnCount === 0) return;

  // Get session context from first entry
  const firstEntry = readJsonlLines(transcriptPath, 0)[0]?.data;
  const branch = firstEntry?.gitBranch || "unknown";
  const started = firstEntry?.timestamp || new Date().toISOString();

  // Determine model from latest turn
  const latestModel = newTurns.length > 0
    ? newTurns[newTurns.length - 1].model
    : meta.model || "unknown";

  const newTurnCount = meta.turnCount + newTurns.length;
  const lastTimestamp = newTurns.length > 0
    ? newTurns[newTurns.length - 1].timestamp
    : started;

  // Find or create the markdown file
  let filePath = findExistingMd(logsPath, project, sessionId);
  let isContinuation = false;

  if (!filePath) {
    // Check if this is a continuation of a recent active session
    const continuationTarget = findContinuationTarget(logsPath, project, sessionId);

    if (continuationTarget) {
      // Continuation: append to existing file
      filePath = continuationTarget;
      isContinuation = true;

      // Read the existing turn count so we number correctly
      const existingTurnCount = parseInt(readFrontmatterField(filePath, "turn_count") || "0", 10);
      const existingSubagentCount = parseInt(readFrontmatterField(filePath, "subagent_count") || "0", 10);

      // Override meta with the parent session's counts
      meta.turnCount = existingTurnCount;
      meta.subagentCount = existingSubagentCount;

      appendContinuationSeparator(filePath, sessionId);

      // Update session_id in frontmatter to include continuation
      const existingSessionId = readFrontmatterField(filePath, "session_id") || "";
      if (!existingSessionId.includes(sessionId.substring(0, 8))) {
        updateFrontmatterField(filePath, "session_id", `"${existingSessionId} + ${sessionId.substring(0, 8)}"`);
      }
    }
  }

  const effectiveTurnCount = meta.turnCount + newTurns.length;

  if (!filePath) {
    // Brand new file: write frontmatter + all turns
    filePath = mdPath(logsPath, project, sessionId, started);
    const frontmatter = buildFrontmatter(
      sessionId, project, branch, started, lastTimestamp,
      effectiveTurnCount, meta.subagentCount, latestModel, "active"
    );
    const turnsMd = newTurns
      .map((t, i) => formatTurn(t, meta.turnCount + i + 1))
      .join("");
    writePrivate(filePath, frontmatter + turnsMd);
  } else {
    // Existing file (same session or continuation): append new turns and update frontmatter
    const turnsMd = newTurns
      .map((t, i) => formatTurn(t, meta.turnCount + i + 1))
      .join("");
    ensurePrivateDir(path.dirname(filePath));
    if (turnsMd) writePrivate(filePath, turnsMd, { append: true });

    updateFrontmatterField(filePath, "last_turn", lastTimestamp);
    updateFrontmatterField(filePath, "turn_count", effectiveTurnCount);
    updateFrontmatterField(filePath, "model", `"${latestModel}"`);
  }

  // Update meta — for continuations, store a pointer to the parent file
  const totalLines = readJsonlLines(transcriptPath, 0).length;
  meta.lastLine = totalLines;
  meta.turnCount = effectiveTurnCount;
  meta.model = latestModel;
  if (isContinuation) {
    meta.continuationOf = filePath;
  }
  saveMeta(logsPath, project, sessionId, meta);
}

// --- Find existing markdown file for a session ---
function findExistingMd(logsPath, project, sessionId) {
  const dir = path.join(logsPath, project);
  if (!fs.existsSync(dir)) return null;
  const prefix = sessionId.substring(0, 8) + "--";
  const files = fs.readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith(".md"));
  return files.length > 0 ? path.join(dir, files[0]) : null;
}

// --- Continuation detection: find recent active session to append to ---
const CONTINUATION_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

function findContinuationTarget(logsPath, project, currentSessionId) {
  const dir = path.join(logsPath, project);
  if (!fs.existsSync(dir)) return null;

  const mdFiles = fs.readdirSync(dir)
    .filter((f) => f.endsWith(".md") && !f.startsWith(currentSessionId.substring(0, 8)));

  let bestMatch = null;
  let bestTime = 0;

  for (const file of mdFiles) {
    const filePath = path.join(dir, file);
    try {
      const content = fs.readFileSync(filePath, "utf8");
      // Only consider files with status: "active"
      const statusMatch = content.match(/^status:\s*"active"/m);
      if (!statusMatch) continue;

      // Parse last_turn timestamp from frontmatter
      const lastTurnMatch = content.match(/^last_turn:\s*(.+)$/m);
      if (!lastTurnMatch) continue;

      const lastTurn = new Date(lastTurnMatch[1].trim()).getTime();
      if (isNaN(lastTurn)) continue;

      const now = Date.now();
      if (now - lastTurn <= CONTINUATION_WINDOW_MS && lastTurn > bestTime) {
        bestMatch = filePath;
        bestTime = lastTurn;
      }
    } catch {
      continue;
    }
  }

  return bestMatch;
}

// --- Read turn_count from existing file's frontmatter ---
function readFrontmatterField(filePath, field) {
  try {
    const content = fs.readFileSync(filePath, "utf8");
    const match = content.match(new RegExp(`^${field}:\\s*(.+)$`, "m"));
    if (!match) return null;
    return match[1].trim().replace(/^"|"$/g, "");
  } catch {
    return null;
  }
}

// --- Append a continuation separator to an existing log ---
function appendContinuationSeparator(filePath, newSessionId) {
  const separator = [
    "",
    `## --- Context reset (session: ${newSessionId.substring(0, 8)}) ---`,
    "",
  ].join("\n");
  writePrivate(filePath, separator, { append: true });
}

// --- Update a single frontmatter field in-place ---
function updateFrontmatterField(filePath, field, value) {
  try {
    let content = fs.readFileSync(filePath, "utf8");
    const regex = new RegExp(`^(${field}:)\\s*.*$`, "m");
    if (regex.test(content)) {
      content = content.replace(regex, `$1 ${value}`);
      writePrivate(filePath, content);
    }
  } catch {
    // Silently fail — don't break the hook
  }
}

main().catch(() => {});
