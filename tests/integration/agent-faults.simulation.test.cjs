"use strict";

const { after, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const RUNNER = path.join(__dirname, "../../skills/performance-audit/delegate/run-agents.cjs");
const OK = JSON.stringify({ findings: [], notes: "ok" });
const result = (more) => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: OK, ...more });
const tool = (id, name) =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input: {} }] } });

/**
 * A stand-in for the Claude Code program: each entry is what it does on its first start. On a second start it always
 * answers well, so a test also sees whether the runner tried again.
 */
const FAULTS = {
  "answers at once": { script: `echo '${result()}'`, saved: true, attempts: 1 },
  "crashes after a complete answer": {
    script: `echo '${result()}'; exit 7`,
    saved: true,
    attempts: 2,
    log: /exited 7/,
  },
  "is killed by the system": { script: "kill -TERM $$", saved: true, attempts: 2, log: /SIGTERM/ },
  "hangs, with a child that hangs too": {
    script: 'sleep 60 & echo $! > "$DIR/child"; wait',
    saved: true,
    attempts: 2,
    log: /time limit/,
  },
  "leaves a daemon that holds its output open": {
    script: `(sleep 60 & echo $! > "$DIR/child"); echo '${result()}'`,
    saved: true,
    attempts: 1,
  },
  "stops in the middle of its answer": {
    script: `echo '{"type":"assistant"}'; echo '{"type":"resu'`,
    saved: true,
    attempts: 2,
    log: /no result event/,
  },
  "answers with text that is no review": {
    script: `echo '${result({ result: "All good!" })}'`,
    saved: true,
    attempts: 2,
    log: /not valid JSON/,
  },
  "declines the task": {
    script: `echo '${result({ stop_reason: "refusal" })}'`,
    saved: true,
    attempts: 2,
    log: /declined the task/,
  },
  "prints 5 MB of noise first": {
    script: `head -c 5000000 /dev/zero | tr '\\0' x; echo; echo '${result()}'`,
    saved: true,
    attempts: 1,
  },
  "runs a tool that is not allowed": {
    script: `echo '${tool("1", "Bash")}'; echo '${result()}'`,
    saved: false,
    attempts: 1,
    log: /STOPPED, a tool outside the allowed set ran \(Bash\)/,
  },
};

describe("agent processes that fail", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-faults-")));
  after(() => fs.rmSync(base, { recursive: true, force: true }));

  const start = (name, script, launcher) => {
    const dir = path.join(base, name.replace(/\W+/g, "-"));
    fs.mkdirSync(path.join(dir, "packets"), { recursive: true });
    fs.mkdirSync(path.join(dir, "repo"));
    fs.writeFileSync(path.join(dir, "packets/u001.md"), "review\n=== REVIEW DATA ===\n");
    const cli = path.join(dir, "fake-claude");
    fs.writeFileSync(
      cli,
      `#!/bin/sh\nDIR='${dir}'\necho x >> "$DIR/starts"\nif [ "$(wc -l < "$DIR/starts")" -gt 1 ]; then echo '${result()}'; exit 0; fi\n${script}\n`,
      { mode: 0o755 },
    );
    const args = ["--harness", "claude", "--launcher", launcher ?? cli, "--model", "fake", "--timeout", "5", "--yes"];
    args.push(
      "--packets",
      path.join(dir, "packets"),
      "--replies",
      path.join(dir, "replies"),
      "--repo",
      path.join(dir, "repo"),
    );
    const began = Date.now();
    const res = spawnSync(process.execPath, [RUNNER, ...args, "--marker", "=== REVIEW DATA ==="], {
      encoding: "utf8",
      timeout: 30000,
    });
    const read = (rel) => (fs.existsSync(path.join(dir, rel)) ? fs.readFileSync(path.join(dir, rel), "utf8") : null);
    return {
      ...res,
      seconds: (Date.now() - began) / 1000,
      reply: read("replies/u001.txt"),
      starts: (read("starts") ?? "").length / 2,
      child: read("child"),
    };
  };
  const isRunning = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  for (const [name, { script, saved, attempts, log }] of Object.entries(FAULTS))
    it(`the agent ${name}`, () => {
      const res = start(name, script);
      assert.equal(res.starts, attempts, res.stderr);
      assert.equal(res.status, saved ? 0 : 3, res.stderr);
      assert.equal(res.reply, saved ? OK : null);
      if (log) assert.match(res.stderr, log);
      assert.ok(res.seconds < 12, `took ${res.seconds} s`);
      if (res.child && /hangs/.test(name))
        assert.equal(isRunning(Number(res.child)), false, "the child of a killed agent still runs");
      else if (res.child) process.kill(Number(res.child), "SIGKILL");
    });

  it("the agent program does not exist", () => {
    const res = start("missing program", "", path.join(base, "no-such-program"));
    assert.equal(res.status, 3);
    assert.equal(res.reply, null);
  });
});
