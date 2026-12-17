"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const runner = require("./run-agents.cjs");

const SCRIPT = path.join(__dirname, "run-agents.cjs");

describe("delegate/run-agents.cjs", () => {
  it("requires --yes approval (exit 4), retries invalid reply, and saves valid replies via --harness command", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-del-"));
    try {
      const repo = path.join(dir, "repo");
      const packets = path.join(dir, "packets");
      const replies = path.join(dir, "replies");
      fs.mkdirSync(repo, { recursive: true });
      fs.mkdirSync(packets, { recursive: true });
      fs.writeFileSync(path.join(packets, "u001.md"), "Prompt\n=== REVIEW DATA ===\nfile\n");
      fs.writeFileSync(path.join(packets, "h000.md"), "Prompt\n=== HOTPATH DATA ===\nflows\n");

      const marker = path.join(dir, "u001-attempt");
      const fakeCli = path.join(dir, "fake-agent.sh");
      fs.writeFileSync(fakeCli, [
        "#!/usr/bin/env bash",
        "if grep -q 'h000.md' \"$1\"; then",
        "  echo '{\"flows\":[]}'",
        `elif [ ! -f "${marker}" ]; then`,
        `  touch "${marker}"`,
        "  echo 'truncated invalid reply'",
        "else",
        "  echo '{\"findings\":[],\"leads\":[],\"open\":[],\"notes\":\"ok\"}'",
        "fi",
      ].join("\n") + "\n");
      fs.chmodSync(fakeCli, 0o755);

      // Without --yes -> exit 4
      let code = 0;
      try {
        execFileSync(process.execPath, [
          SCRIPT, "--harness", "command", "--command", `${fakeCli} {prompt_file}`,
          "--packets", packets, "--replies", replies, "--repo", repo, "--marker", "=== REVIEW DATA ===",
        ], { encoding: "utf8" });
      } catch (e) { code = e.status; }
      assert.equal(code, 4);

      // With --yes --retries 1 -> retries invalid u001 reply and succeeds!
      execFileSync(process.execPath, [
        SCRIPT, "--harness", "command", "--command", `${fakeCli} {prompt_file}`,
        "--packets", packets, "--replies", replies, "--repo", repo, "--marker", "=== REVIEW DATA ===",
        "--yes", "--parallel", "2", "--retries", "1",
      ], { encoding: "utf8" });
      assert.match(fs.readFileSync(path.join(replies, "u001.txt"), "utf8"), /"findings"/);
      assert.match(fs.readFileSync(path.join(replies, "h000.txt"), "utf8"), /"flows"/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("generates read-only per-harness configs, parses harness reply streams, and flags forbidden tools and invalid replies", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "perf-del-h-"));
    try {
      for (const h of ["opencode", "claude", "codex", "agy", "copilot", "command"]) {
        assert.ok(runner.HARNESSES[h], `missing harness ${h}`);
      }

      // 1. OpenCode config + args (v1 & v2) + stream reply parser
      const baseOpts = {
        harness: "opencode",
        model: "anthropic/claude-sonnet-4-5",
        effort: "high",
        repo: "/tmp/repo",
        packets: "/tmp/packets",
        read: ["/tmp/extra-ctx"],
        deny: ["/tmp/secret"],
        write: [],
      };
      const ocCfg = runner.agentConfig(baseOpts);
      const agent = ocCfg.agent[runner.AGENT];
      assert.equal(agent.permission["*"], "deny");
      assert.equal(agent.permission.read, "allow");
      assert.equal(agent.permission.grep, "allow");
      assert.equal(agent.permission.glob, "allow");
      assert.equal(agent.permission.external_directory["/tmp/extra-ctx"], "allow");
      assert.equal(agent.permission.external_directory["/tmp/secret"], "deny");

      assert.deepEqual(runner.opencodeArgs(baseOpts, "prompt", "/tmp/work", 1), ["run", "--agent", runner.AGENT, "-m", "anthropic/claude-sonnet-4-5", "--variant", "high", "--format", "json", "--dir", "/tmp/work", "prompt"]);
      assert.deepEqual(runner.opencodeArgs(baseOpts, "prompt", "/tmp/work", 2), ["run", "--standalone", "--format", "json", "--agent", runner.AGENT, "-m", "anthropic/claude-sonnet-4-5#high", "prompt"]);

      const ocRaw = path.join(tmp, "opencode.jsonl");
      fs.writeFileSync(ocRaw, [
        JSON.stringify({ type: "tool_use", part: { tool: "read", state: { status: "completed", input: { filePath: "a.js" } } } }),
        JSON.stringify({ type: "text", part: { text: '{"findings":[]}' } }),
        JSON.stringify({ type: "step_finish", part: { reason: "stop" } }),
      ].join("\n"));
      const ocRep = runner.HARNESSES.opencode.reply(ocRaw, null, { code: 0 });
      assert.equal(ocRep.error, undefined);
      assert.equal(ocRep.text, '{"findings":[]}');
      assert.equal(ocRep.calls.length, 1);

      // 2. Claude stream-json start args + reply parser
      const claudeStart = runner.HARNESSES.claude.start({ ...baseOpts, harness: "claude", launcher: null }, "prompt");
      assert.equal(claudeStart.cmd, "claude");
      assert.ok(claudeStart.args.includes("--disable-slash-commands"));
      assert.ok(claudeStart.args.includes("--strict-mcp-config"));
      const claudeRaw = path.join(tmp, "claude.jsonl");
      fs.writeFileSync(claudeRaw, [
        JSON.stringify({ type: "system", subtype: "init", tools: ["Read", "Grep", "Glob"] }),
        JSON.stringify({ type: "result", subtype: "success", is_error: false, result: '{"findings":[]}' }),
      ].join("\n"));
      const claudeRep = runner.HARNESSES.claude.reply(claudeRaw);
      assert.equal(claudeRep.text, '{"findings":[]}');
      assert.deepEqual(claudeRep.tools, ["Read", "Grep", "Glob"]);

      // 3. Agy effort args and read-only sandbox settings
      assert.deepEqual(runner.agyEffortArgs({ model: "gemini-4-neon", effort: "high" }), ["--effort", "high"]);
      assert.deepEqual(runner.agyEffortArgs({ model: "gemini-4-neon-xhigh", effort: null }), []);
      const agyCfg = runner.agySettings(baseOpts);
      assert.equal(agyCfg.enableTerminalSandbox, true);
      assert.equal(agyCfg.allowNonWorkspaceAccess, false);
      assert.ok(agyCfg.permissions.deny.includes("write_file(*)"));
      assert.ok(agyCfg.permissions.deny.includes("mcp(*)"));

      // 4. Copilot stream reply parser & MCP list helper
      assert.ok(Array.isArray(runner.copilotMcpServers()));
      const copilotRaw = path.join(tmp, "copilot.jsonl");
      fs.writeFileSync(copilotRaw, [
        JSON.stringify({ type: "assistant.message", data: { content: '{"findings":[]}' } }),
      ].join("\n"));
      const copilotRep = runner.HARNESSES.copilot.reply(copilotRaw, null, { code: 0 });
      assert.equal(copilotRep.error, undefined);
      assert.equal(copilotRep.text, '{"findings":[]}');

      // 5. Forbidden tool detector catches write/bash calls while allowing read/grep/glob
      assert.deepEqual(runner.forbidden(baseOpts, [{ tool: "read", status: "completed" }, { tool: "grep", status: "completed" }]), []);
      assert.equal(runner.forbidden(baseOpts, [{ tool: "read", status: "completed" }, { tool: "bash", status: "completed" }]).length, 1);

      // 6. invalidReply detects missing JSON object vs valid findings/verdicts/flows/entries
      assert.equal(runner.invalidReply('{"findings":[]}'), null);
      assert.equal(runner.invalidReply('{"verdicts":[]}'), null);
      assert.equal(runner.invalidReply('{"flows":[]}'), null);
      assert.equal(runner.invalidReply('{"entries":[]}'), null);
      assert.ok(runner.invalidReply("sorry I cannot complete this"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
