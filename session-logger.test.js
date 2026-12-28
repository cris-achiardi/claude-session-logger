"use strict";
// Run: node --test
// Each test runs the real script with a temporary home folder.

const { test } = require("node:test");
const assert = require("node:assert");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SCRIPT = path.join(__dirname, "session-logger.js");
const SESSION = "a1b2c3d4-0000-0000-0000-000000000000";
const POSIX = process.platform !== "win32";

// Preloaded into the script: reports a POSIX platform and records modes, in order.
const RECORDER = `
const fs = require("fs");
Object.defineProperty(process, "platform", { value: "linux" });
const calls = [];
for (const name of ["mkdirSync", "writeFileSync", "appendFileSync", "chmodSync"]) {
  const original = fs[name];
  fs[name] = (target, ...args) => {
    const options = args[args.length - 1];
    const existed = fs.existsSync(target);
    calls.push({ name, target, existed, mode: name === "chmodSync" ? args[0] : options && options.mode });
    return original(target, ...args);
  };
}
const write = fs.writeFileSync;
process.on("exit", () => write(process.env.CALLS, JSON.stringify(calls)));
`;

function setup(turns) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "logger-"));
  const logs = path.join(home, "logs");
  const transcript = path.join(home, "transcript.jsonl");
  fs.mkdirSync(path.join(home, ".claude"));
  fs.writeFileSync(path.join(home, ".claude", ".session-logger.json"), JSON.stringify({ logsPath: logs, enabled: true }));
  fs.writeFileSync(path.join(home, "recorder.js"), RECORDER);

  const say = (user, assistant) => {
    const timestamp = new Date().toISOString();
    for (const entry of [
      { type: "user", timestamp, message: { content: user } },
      { type: "assistant", timestamp, message: { content: [{ type: "text", text: assistant }] } },
    ]) fs.appendFileSync(transcript, JSON.stringify(entry) + "\n");
  };
  for (const [user, assistant] of turns) say(user, assistant);

  const run = ({ record = false, args = [], session = SESSION } = {}) => {
    const calls = path.join(home, "calls.json");
    execFileSync(process.execPath, [...(record ? ["-r", path.join(home, "recorder.js")] : []), SCRIPT, ...args], {
      input: JSON.stringify({ session_id: session, transcript_path: transcript, cwd: path.join(home, "app") }),
      env: { ...process.env, HOME: home, USERPROFILE: home, CALLS: calls },
    });
    return record ? JSON.parse(fs.readFileSync(calls, "utf8")) : null;
  };
  const project = path.join(logs, "app");
  const logFiles = () => fs.readdirSync(project).filter((f) => f.endsWith(".md"));
  const log = () => fs.readFileSync(path.join(project, logFiles()[0]), "utf8");
  return { logs, project, say, run, logFiles, log };
}

// Every mkdir/write asks for a private mode, and anything that already existed was tightened first.
function assertPrivate(calls) {
  const tightened = new Set();
  assert.ok(calls.length > 0);
  for (const { name, target, existed, mode } of calls) {
    const want = name === "mkdirSync" ? 0o700 : 0o600;
    if (name === "chmodSync") {
      assert.ok(mode === 0o600 || mode === 0o700, `${target} ${mode}`);
      tightened.add(`${target} ${mode}`);
    } else {
      assert.strictEqual(mode, want, `${name} ${target}`);
      if (existed && name !== "mkdirSync") assert.ok(tightened.has(`${target} ${want}`), `not tightened: ${target}`);
    }
  }
  for (const { name, target } of calls) {
    if (name === "mkdirSync") assert.ok(tightened.has(`${target} ${0o700}`), `not tightened: ${target}`);
  }
}

test("new logs, metadata and folders are created private", () => {
  const { run } = setup([["hello", "hi"]]);
  assertPrivate(run({ record: true }));
});

test("existing logs, metadata and folders are tightened before writing", () => {
  const { run, say, project } = setup([["hello", "hi"]]);
  run();
  say("again", "ok");
  const calls = run({ record: true });
  assertPrivate(calls);
  const chmods = calls.filter((c) => c.name === "chmodSync").map((c) => c.target);
  assert.ok(chmods.includes(project) && chmods.includes(path.join(project, ".meta")));
  assertPrivate(run({ record: true, args: ["--subagent-count"] }));
  assertPrivate(run({ record: true, args: ["--session-end"] }));
});

test("a continuation session writes to the existing log privately", () => {
  const { run, logFiles, log } = setup([["hello", "hi"]]);
  run();
  assertPrivate(run({ record: true, session: "ffffffff-0000" }));
  assert.strictEqual(logFiles().length, 1);
  assert.match(log(), /Context reset/);
});

test("real modes with umask 022", { skip: !POSIX && "needs POSIX" }, () => {
  const umask = process.umask(0o022);
  try {
    const { run, logs, project, logFiles } = setup([["hello", "hi"]]);
    run();
    const mode = (p) => fs.statSync(p).mode & 0o777;
    const md = path.join(project, logFiles()[0]);
    const meta = path.join(project, ".meta", `${SESSION}.json`);
    const check = () => {
      for (const dir of [project, path.dirname(meta)]) assert.strictEqual(mode(dir), 0o700, dir);
      for (const file of [md, meta]) assert.strictEqual(mode(file), 0o600, file);
    };
    assert.strictEqual(mode(logs), 0o700);
    check();
    for (const dir of [project, path.dirname(meta)]) fs.chmodSync(dir, 0o755);
    for (const file of [md, meta]) fs.chmodSync(file, 0o644);
    run({ args: ["--subagent-count"] });
    fs.appendFileSync(path.join(logs, "..", "transcript.jsonl"), JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { content: "more" } }) + "\n");
    run();
    check();
  } finally {
    process.umask(umask);
  }
});

test("file names hold no prompt text and later turns reuse the file", () => {
  const { run, say, logFiles, log } = setup([["Acme merger notes", "ok"]]);
  run();
  say("second", "ok");
  run();
  assert.strictEqual(logFiles().length, 1);
  assert.match(logFiles()[0], /^a1b2c3d4--\d{4}-\d\d-\d\d\.md$/);
  assert.match(log(), /## Turn 2/);
});

// Synthetic values, built in pieces so secret scanners ignore this file.
const X = "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const SECRETS = {
  anthropic: ["sk-" + "ant-api03-", X],
  openai: ["sk-" + "proj-", X],
  stripe: ["sk_" + "live_", X],
  github: ["gh" + "p_", X],
  githubFineGrained: ["github" + "_pat_", X],
  gitlab: ["glpat" + "-", X],
  npm: ["npm" + "_", X],
  slack: ["xox" + "b-", "123456789012-" + X],
  aws: ["AK" + "IA", "ABCDEFGH12345678"],
  google: ["AI" + "za", X],
  jwt: ["ey" + "JhbGciOi.ey" + "JzdWIiOi.", X],
  bearer: ["Authorization: Bearer ", X],
  bearerLettersOnly: ["Authorization: Bearer ", "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"],
  bearerLowercase: ["authorization: bearer ", "abcdefghijklmnopqrstuvwxyz"],
  bearerJson: ['{"Authorization": "Bearer ', "abcdefghijkl", '"}'],
  bearerWithoutHeader: ["the bearer ", "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"],
  tokenParameter: ['Authorization: Token token="', "hunter2pass", '"'],
  tokenShortParameter: ['Authorization: Token token="', "Zq7", '"'],
  tokenOtherParameter: ["Authorization: Token key='", "hunter2pass", "'"],
  basicShort: ["Authorization: Basic ", Buffer.from("user:pass").toString("base64")],
  url: ["postgres://admin:", "hunter2pass", "@db.example.com/x"],
  env: ["DB_PASSWORD=", "hunter2pass"],
  json: ['"client_secret": "', "correct horse battery", '"'],
  escapedJson: ['curl -d "{\\"user\\":\\"ada\\",\\"password\\":\\"', "hunter2pass", '\\"}"'],
  escapedJsonSpaces: ['"{\\"api_key\\": \\"', "correct horse battery", '\\"}"'],
  awsSecret: ["AWS_SECRET_ACCESS_KEY=", X],
  privateKey: ["-----BEGIN RSA PRIVATE" + " KEY-----\n", X, "\n-----END RSA PRIVATE" + " KEY-----"],
};

for (const [name, [before, value, after = ""]] of Object.entries(SECRETS)) {
  test(`masks ${name} in prompts and responses`, () => {
    const text = `Use ${before}${value}${after} please`;
    const { run, log } = setup([[text, text]]);
    run();
    assert.ok(!log().includes(value), log());
    assert.strictEqual(log().match(/\[REDACTED\]/g)?.length, 2);
    assert.strictEqual(log().match(/ please/g).length, 2);
  });
}

test("masks a credential that the 500 character limit would cut", () => {
  const { run, log } = setup([["x".repeat(480) + " " + "gh" + "p_" + X, "ok"]]);
  run();
  assert.ok(!log().includes(X.slice(0, 10)), log());
});

test("leaves ordinary text alone", () => {
  // Positive control: also passes without masking.
  const text = "Set max_tokens: 100000, fix the task-list-component-2024 token count, "
    + "see https://example.com:8080/a@b and basic responsibilities of the sk-learn-pipeline-wrapper.";
  const { run, log } = setup([[text, "ok"]]);
  run();
  assert.ok(log().includes(text), log());
});
