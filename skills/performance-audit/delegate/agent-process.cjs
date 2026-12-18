"use strict";

/** Runs one agent process with a time limit and saves its raw output. */

const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const harnesses = require("./harnesses.cjs");
const { messageOf } = require("../lib/errors.cjs");

/** @typedef {import("./harnesses.cjs").Options} Options */
/** @typedef {import("./harnesses.cjs").AgentReply} AgentReply */
/** @typedef {import("./harnesses.cjs").ToolCall} ToolCall */
/** @typedef {{ code: number | null, signal: NodeJS.Signals | null, killed: boolean, reply: AgentReply }} AgentRun */

/**
 * OpenCode 1.x can resolve models in the same configuration as its reviewer.
 * @param {Options} opts
 */
function checkOpenCodeModel(opts) {
  // Do not gate the standalone 2.x reviewer on a catalog with unverified configuration semantics.
  if (opts.harness !== "opencode" || harnesses.opencodeMajor() !== 1) return true;
  const cwd = path.join(opts.replies, ".work");
  fs.mkdirSync(cwd, { recursive: true });
  const model = opts.model ?? "";
  const provider = model.split("/", 1)[0] ?? "";
  const catalog = childProcess.spawnSync("opencode", ["models", provider], {
    cwd,
    env: { ...process.env, ...harnesses.opencodeEnv(opts) },
    encoding: "utf8",
    timeout: 30000,
  });
  if (catalog.status === 0 && catalog.stdout.split(/\r?\n/).some((line) => line.trim() === model)) return true;
  const reason = catalog.error
    ? catalog.error.message
    : catalog.status === 0
      ? "model not listed"
      : `could not list models for provider ${provider} (exit ${catalog.status})`;
  log(
    opts,
    `OpenCode cannot resolve model ${opts.model}: ${reason}. Check the OpenCode model catalog. On OMP, use the native reviewers in DELEGATION.md.`,
  );
  return false;
}

// Serialise `agy` startup until each process emits its `init` event (after Keychain OAuth check/refresh): concurrent
// `agy` refreshes within 5 minutes of token expiry collide on macOS Keychain (`exit status 45`) and delete the shared
// IDE token.
/** @type {Promise<void>} */
let agyStartupChain = Promise.resolve();

/**
 * Stops a timed-out agent and everything it started. Windows has no process groups for a negative pid
 * (process.kill(-pid) throws ESRCH there and the agent keeps running), so use taskkill /T there.
 * @param {import("node:child_process").ChildProcess} child
 */
function killTree(child) {
  const direct = () => {
    try {
      child.kill("SIGKILL");
    } catch {
      /* ended */
    }
  };
  if (process.platform === "win32") {
    // The full path: Windows looks for a bare program name in the current directory first, which can be the target.
    const taskkill = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
    try {
      // A failed spawn emits "error" instead of throwing, and taskkill can fail (access denied): fall back to the direct kill.
      childProcess
        .spawn(taskkill, ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" })
        .on("error", direct)
        .on("exit", (code) => {
          if (code) direct();
        });
      return;
    } catch {
      /* fall through to the direct kill */
    }
  } else if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      /* group already gone */
    }
  }
  direct();
}

/**
 * Why a run did not finish, or "": killed at the time limit, ended by a signal, or a nonzero exit status.
 * @param {AgentRun} run
 */
const unfinished = (run) =>
  run.killed
    ? "was killed at the time limit"
    : run.signal
      ? `was ended by ${run.signal}`
      : run.code !== 0
        ? `exited ${run.code}`
        : "";

/**
 * Runs one agent.
 * @param {Options} opts
 * @param {string} prompt
 * @param {string} rawFile
 * @returns {Promise<AgentRun>}
 */
async function runAgent(opts, prompt, rawFile) {
  const work = path.join(opts.replies, ".work");
  fs.mkdirSync(work, { recursive: true });
  const harness = harnesses.HARNESSES[opts.harness];
  const replyFile = `${rawFile}.reply`;
  /** @type {() => void} */
  let releaseGate = () => undefined;
  if (opts.harness === "agy") {
    const prev = agyStartupChain;
    agyStartupChain = new Promise((resolve) => {
      releaseGate = resolve;
    });
    await prev;
  }
  /** @type {import("./harnesses.cjs").LaunchSpec} */
  let spec;
  try {
    spec = harness.start(opts, prompt, work, replyFile);
  } catch (error) {
    releaseGate();
    throw error;
  }
  const { cmd, args, env } = spec;
  return new Promise((resolve) => {
    const out = fs.openSync(rawFile, "w");
    const err = fs.openSync(`${rawFile}.err`, "w");
    let gateOpen = opts.harness !== "agy";
    /** @type {NodeJS.Timeout | undefined} */
    let gateTimer;
    const openGate = () => {
      if (gateOpen) return;
      gateOpen = true;
      clearTimeout(gateTimer);
      releaseGate();
    };
    if (!gateOpen) gateTimer = setTimeout(openGate, 5000);
    /** @type {import("node:child_process").StdioOptions} */
    const stdio = [spec.stdin === undefined ? "ignore" : "pipe", opts.harness === "agy" ? "pipe" : out, err];
    const child = childProcess.spawn(cmd, args, {
      cwd: work,
      env: { ...process.env, ...env },
      stdio,
      detached: true,
    });
    let stdinError = "";
    if (child.stdin) {
      child.stdin.on("error", (error) => {
        stdinError = messageOf(error);
      });
      child.stdin.end(spec.stdin);
    }
    if (child.stdout) {
      child.stdout.on("data", (chunk) => {
        try {
          fs.writeSync(out, chunk);
        } catch {
          /* closed */
        }
        openGate();
      });
    }
    let killed = false;
    // Some agent command lines do not stop on SIGTERM: kill the whole process group.
    const timer = setTimeout(() => {
      killed = true;
      killTree(child);
    }, opts.timeout * 1000);
    let settled = false;
    /** @type {NodeJS.Signals | null} */
    let signal = null;
    /** @param {number | null} code */
    const done = (code) => {
      if (settled) return;
      settled = true;
      openGate();
      clearTimeout(timer);
      // No data event may write to `out` after it is closed: its descriptor number can then belong to another file.
      child.stdout?.destroy();
      try {
        fs.closeSync(out);
      } catch {
        /* closed */
      }
      try {
        fs.closeSync(err);
      } catch {
        /* closed */
      }
      const reply = harness.reply(rawFile, replyFile);
      if (child.stdin && (stdinError || !child.stdin.writableFinished)) {
        delete reply.text;
        reply.error =
          reply.error ||
          `could not send the prompt on stdin: ${stdinError || "the agent exited before the write finished"}`;
      }
      resolve({ code, signal, killed, reply });
    };
    child.on("error", () => done(127));
    // "exit", not "close": a process that the agent started (a daemon, or one that escaped the process group) can keep
    // the standard output open after the agent ends or after the time-limit kill, and "close" then never comes. With a
    // pipe (agy), wait a short time after the exit for the last output, then stop reading.
    child.on("exit", (code, sig) => {
      signal = sig;
      if (!child.stdout || child.stdout.closed) {
        done(code);
        return;
      }
      const grace = setTimeout(() => done(code), 2000);
      child.stdout.once("close", () => {
        clearTimeout(grace);
        done(code);
      });
    });
  });
}

/**
 * The tool calls that the limits do not allow; empty when the harness does not report its tool calls.
 * @param {Options} opts
 * @param {ToolCall[]} [calls]
 */
function forbidden(opts, calls = []) {
  const h = harnesses.HARNESSES[opts.harness];
  if (!h.readTools) return [];
  const allowed = [...h.readTools, ...(opts.write.length ? (h.writeTools ?? []) : [])];
  return calls.filter((c) => !allowed.includes(c.tool) && c.status === "completed");
}

/**
 * The first line of the standard error of an agent process that is not empty, or "" (the cause when a harness cannot start).
 * @param {string} rawFile
 */
function firstErrorLine(rawFile) {
  let text = "";
  try {
    text = fs.readFileSync(`${rawFile}.err`, "utf8");
  } catch {
    return "";
  }
  return (
    text
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean) || ""
  ).slice(0, 300);
}

/**
 * @param {Pick<Options, "replies">} opts
 * @param {string} line
 */
function log(opts, line) {
  const text = `${new Date().toISOString()} ${line}\n`;
  fs.appendFileSync(path.join(opts.replies, "run-agents.log"), text);
  process.stderr.write(`run-agents: ${line}\n`);
}

module.exports = {
  checkOpenCodeModel,
  firstErrorLine,
  forbidden,
  log,
  runAgent,
  unfinished,
};
