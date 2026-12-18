"use strict";

/** How to start one read-only agent of each harness, and how to read its reply. */

const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const agentReply = require("../lib/agent-reply.cjs");
const sanitize = require("../lib/sanitize.cjs");

const { isRecord } = agentReply;

/** @typedef {import("../lib/types").Json} Json */
/** @typedef {"opencode" | "claude" | "codex" | "agy" | "copilot" | "command"} HarnessName */

/**
 * @typedef {object} CommonOptions
 * @property {HarnessName} harness
 * @property {string | null} command set only for the `command` harness
 * @property {string | null} launcher
 * @property {string | null} effort
 * @property {string | null} model null only for the `command` harness
 * @property {string} replies
 * @property {string} repo
 * @property {string[]} read
 * @property {string[]} deny
 * @property {string[]} write
 * @property {string[]} only
 * @property {number} parallel
 * @property {number} timeout seconds
 * @property {number} until no agent starts after this time, in milliseconds since 1970; 0: no limit
 * @property {number} retries
 * @property {boolean} yes
 */
/** @typedef {CommonOptions & { selfTest: false, packets: string, marker: string }} RunOptions */
/** @typedef {CommonOptions & { selfTest: true, packets: string | null, marker: string | null }} SelfTestOptions */
/** @typedef {RunOptions | SelfTestOptions} Options */

/** @typedef {{ tool: string, status: string, input?: unknown }} ToolCall */

/**
 * @typedef {object} AgentReply
 * @property {string} [text]
 * @property {string} [error]
 * @property {ToolCall[]} [calls] absent when the harness does not report its tool calls
 * @property {string[]} [tools] every tool that the agent has, when the harness reports them
 */

/**
 * @typedef {object} LaunchSpec
 * @property {string} cmd
 * @property {string[]} args
 * @property {Record<string, string>} [env]
 * @property {string} [stdin]
 */

/**
 * @typedef {object} Harness
 * @property {boolean} tested
 * @property {(opts: Options, prompt: string, work: string, replyFile: string) => LaunchSpec} start
 * @property {(raw: string, replyFile: string) => AgentReply} reply
 * @property {string[] | null} readTools null when the harness does not report its tool calls
 * @property {string[] | null} writeTools
 * @property {string[]} [shellTools]
 * @property {boolean} [readsOutside]
 */

// The fields that each reply reader uses. The streams are untrusted, so every field is unchecked.
/** @typedef {{ type?: unknown, part?: unknown }} OpencodeEvent */
/** @typedef {{ tool?: unknown, text?: unknown, state?: unknown }} OpencodePart */
/**
 * @typedef {object} ClaudeEvent
 * @property {unknown} [type]
 * @property {unknown} [subtype]
 * @property {unknown} [message]
 * @property {unknown} [tools]
 * @property {unknown} [stop_reason]
 * @property {unknown} [is_error]
 * @property {unknown} [result]
 */
/** @typedef {{ event?: unknown, step_update?: unknown, result?: unknown }} AgyEvent */
/** @typedef {{ step_type?: unknown, state?: unknown, tool_name?: unknown, tool_info?: unknown }} AgyStep */
/** @typedef {{ status?: unknown, error?: unknown, response?: unknown, denied_actions?: unknown }} AgyResult */
/** @typedef {{ type?: unknown, agentId?: unknown, data?: unknown }} CopilotEvent */
/**
 * @typedef {object} CopilotData
 * @property {unknown} [content]
 * @property {unknown} [toolRequests]
 * @property {unknown} [toolCallId]
 * @property {unknown} [toolName]
 * @property {unknown} [arguments]
 * @property {unknown} [success]
 */

const AGENT = "auditreader";

const READ_TOOLS = ["read", "glob", "grep", "list"];

// Every agent of an audit runs at this reasoning effort unless the user names another. Harness defaults vary, and
// some are "none" for a model of a custom provider.
const DEFAULT_EFFORT = "high";

/** @param {Pick<Options, "effort">} opts */
const effortOf = (opts) => opts.effort || DEFAULT_EFFORT;

/** @param {Pick<Options, "model">} opts */
function modelOf(opts) {
  if (!opts.model) throw new Error("--model is required");
  return opts.model;
}

/**
 * The directories that an agent reads.
 * @param {Options} opts
 */
const readDirs = (opts) => [opts.repo, ...(opts.packets ? [opts.packets] : []), ...opts.read];

/**
 * @param {unknown} value
 * @returns {Json}
 */
const asRecord = (value) => (isRecord(value) ? value : {});

/**
 * @param {unknown} value
 * @returns {Json[]}
 */
const asRecords = (value) => (Array.isArray(value) ? value.filter(isRecord) : []);

/** @type {number | null | undefined} */
let opencodeMajorCache;

/** The major version of the `opencode` on PATH, or null when it cannot be read. */
function opencodeMajor() {
  if (opencodeMajorCache === undefined) {
    const r = childProcess.spawnSync("opencode", ["--version"], { encoding: "utf8", timeout: 30000 });
    const m = /(\d+)\.\d+\.\d+/.exec(`${r.stdout || ""} ${r.stderr || ""}`);
    opencodeMajorCache = r.status === 0 && m ? Number(m[1]) : null;
  }
  return opencodeMajorCache;
}

/**
 * The `opencode run` arguments of one agent. opencode 2.x has no --variant or --dir: the effort is the model variant
 * (a variant in --model is kept), the process starts in `work`, and --standalone keeps the agent off the background
 * service, which keeps the configuration of the first process that started it.
 * @param {Pick<Options, "model" | "effort">} opts
 * @param {string} prompt
 * @param {string} work
 * @param {number} major
 */
function opencodeArgs(opts, prompt, work, major) {
  const named = modelOf(opts);
  if (major < 2)
    return [
      "run",
      "--agent",
      AGENT,
      "-m",
      named,
      "--variant",
      effortOf(opts),
      "--format",
      "json",
      "--dir",
      work,
      prompt,
    ];
  const model = named.includes("#") ? named : `${named}#${effortOf(opts)}`;
  return ["run", "--standalone", "--format", "json", "--agent", AGENT, "-m", model, prompt];
}

/**
 * A JSON configuration file of the user, with whole-line comments removed; {} when it cannot be read as an object.
 * @param {string} file
 */
function readUserConfig(file) {
  if (!fs.existsSync(file)) return {};
  try {
    return asRecord(JSON.parse(fs.readFileSync(file, "utf8").replace(/^\s*\/\/.*$/gm, "")));
  } catch {
    return {};
  }
}

/** The MCP servers of the user's opencode configuration, by name and type. Only the names and types are read. */
function mcpServers() {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  /** @type {Record<string, "local" | "remote">} */
  const servers = {};
  for (const name of ["opencode.json", "opencode.jsonc", "config.json"]) {
    const { mcp } = readUserConfig(path.join(base, "opencode", name));
    for (const [server, value] of Object.entries(asRecord(mcp)))
      servers[server] = asRecord(value).type === "local" ? "local" : "remote";
  }
  return servers;
}

/** The MCP servers of the user's Copilot CLI configuration, by name. Only the server names are read. */
function copilotMcpServers() {
  const base = process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot");
  return Object.keys(asRecord(readUserConfig(path.join(base, "mcp-config.json")).mcpServers));
}

/** @param {string} dir */
const copilotRulePath = (dir) => dir.replace(/\\/g, "/");

/**
 * The opencode configuration of the agents: deny everything, then allow the read tools on the named directories.
 * @param {Options} opts
 */
function agentConfig(opts) {
  /** @type {Record<string, string>} */
  const external = { "*": "deny" };
  for (const dir of [...readDirs(opts), ...opts.write]) {
    external[dir] = "allow";
    external[`${dir}/*`] = "allow";
  }
  // The last matching rule wins in opencode, and a key keeps its first position: remove it, so the deny comes last.
  for (const rule of opts.deny.flatMap((dir) => [dir, `${dir}/*`])) {
    delete external[rule];
    external[rule] = "deny";
  }
  /** @type {Record<string, string | Record<string, string>>} */
  const permission = {
    "*": "deny",
    ...Object.fromEntries(READ_TOOLS.map((t) => [t, "allow"])),
    external_directory: external,
  };
  // opencode matches edit patterns against the path relative to the workspace root, and the work directory is not
  // the repository: give each directory in both forms.
  if (opts.write.length)
    permission.edit = {
      "*": "deny",
      ...Object.fromEntries(
        opts.write.flatMap((d) =>
          [d, d.replace(/^\//, "")].flatMap((x) => [
            [x, "allow"],
            [`${x}/*`, "allow"],
          ]),
        ),
      ),
    };
  const mcp = Object.fromEntries(
    Object.entries(mcpServers()).map(([name, type]) => [
      name,
      type === "local"
        ? { type: "local", command: ["true"], enabled: false }
        : { type: "remote", url: "https://invalid.invalid", enabled: false },
    ]),
  );
  return {
    $schema: "https://opencode.ai/config.json",
    mcp,
    agent: { [AGENT]: { mode: "primary", description: "Read-only performance audit agent", permission } },
  };
}

/** @param {Options} opts */
function opencodeEnv(opts) {
  return { OPENCODE_CONFIG_CONTENT: JSON.stringify(agentConfig(opts)) };
}

/** @param {string} text */
const shellQuote = (text) => `'${text.replace(/'/g, "'\\''")}'`;

/**
 * The reply that `read` finds in an event stream, or why there is none.
 * @param {() => string} read
 * @param {ToolCall[]} calls
 * @returns {AgentReply}
 */
function streamReply(read, calls) {
  try {
    return { text: read(), calls };
  } catch (error) {
    if (!(error instanceof agentReply.OutputError)) throw error;
    return { error: error.message, calls };
  }
}

/**
 * How to start one agent of each harness, and how to read its reply. `start` returns the command; `reply` reads the
 * saved output and returns { text } or { error }, with the tool calls when the harness reports them.
 * @type {Record<HarnessName, Harness>}
 */
const HARNESSES = {
  opencode: {
    tested: true,
    start: (opts, prompt, work) => ({
      cmd: "opencode",
      args: opencodeArgs(opts, prompt, work, opencodeMajor() ?? 1),
      env: opencodeEnv(opts),
    }),
    reply: (raw) => {
      const lines = jsonLines(raw);
      const replyEvents = lines.filter(agentReply.isOpencodeEvent);
      if (!replyEvents.length) return { error: "no opencode events" };
      /** @type {OpencodeEvent[]} */
      const events = lines;
      const calls = events
        .filter((e) => e.type === "tool_use" && isRecord(e.part))
        .map((e) => {
          /** @type {OpencodePart} */
          const part = asRecord(e.part);
          const state = asRecord(part.state);
          return { tool: String(part.tool ?? ""), status: String(state.status ?? ""), input: state.input };
        });
      return streamReply(() => agentReply.opencodeReply(replyEvents, "agent"), calls);
    },
    readTools: READ_TOOLS,
    writeTools: ["write", "edit"],
  },
  // Claude Code in print mode.
  claude: {
    tested: true,
    start: (opts, prompt) => ({
      ...launch(opts, "claude"),
      args: [
        ...launch(opts, "claude").args,
        "-p",
        prompt,
        "--effort",
        effortOf(opts),
        "--output-format",
        "stream-json",
        "--verbose",
        "--model",
        modelOf(opts),
        // Read rules with a path limit the read tools (Read, Grep, Glob, LS) to the named directories; dontAsk denies
        // every call that no rule allows. A rule path that starts with // is absolute.
        // --tools sets the built-in tools of the agent; without it Claude Code also gives agent, schedule, worktree,
        // message, and skill tools. --disable-slash-commands removes the skills.
        "--tools",
        ["Read", "Grep", "Glob", ...(opts.write.length ? ["Write", "Edit"] : [])].join(","),
        "--disable-slash-commands",
        "--permission-mode",
        "dontAsk",
        "--allowedTools",
        [...readDirs(opts).map((d) => `Read(/${d}/**)`), ...opts.write.map((d) => `Edit(/${d}/**)`)].join(","),
        "--disallowedTools",
        [
          "Bash",
          "WebFetch",
          "WebSearch",
          "Task",
          "NotebookEdit",
          ...opts.deny.map((d) => `Read(/${d}/**)`),
          ...(opts.write.length ? [] : ["Write", "Edit", "MultiEdit"]),
        ].join(","),
        "--strict-mcp-config",
        "--mcp-config",
        JSON.stringify({ mcpServers: {} }),
        ...[...readDirs(opts), ...opts.write].flatMap((d) => ["--add-dir", d]),
      ],
    }),
    reply: (raw) => {
      /** @type {ClaudeEvent[]} */
      const events = jsonLines(raw);
      /** @param {ClaudeEvent} e */
      const contentOf = (e) => asRecords(asRecord(e.message).content);
      const result = events.filter((e) => e.type === "result").pop();
      const errors = new Set(
        events
          .filter((e) => e.type === "user")
          .flatMap(contentOf)
          .filter((c) => c.type === "tool_result" && c.is_error)
          .map((c) => c.tool_use_id),
      );
      const calls = events
        .filter((e) => e.type === "assistant")
        .flatMap(contentOf)
        .filter((c) => c.type === "tool_use")
        .map((c) => ({
          tool: String(c.name ?? ""),
          status: errors.has(c.id) ? "error" : "completed",
          input: c.input,
        }));
      // The tools of the agent, from its first event: the self-test compares them with the read set.
      const init = events.find((e) => e.type === "system" && e.subtype === "init");
      const tools = Array.isArray(init?.tools) ? init.tools.map(String) : undefined;
      if (!result) return { error: "no result event (the agent did not finish)", calls, tools };
      if (result.stop_reason === "refusal")
        return {
          error: "the agent declined the task (refusal: the safety classifier of the provider stopped the reply)",
          calls,
          tools,
        };
      if (result.is_error || result.subtype !== "success")
        return {
          error: `the agent run ended with an error (${sanitize.cleanText(result.subtype || "unknown", 60)})`,
          calls,
          tools,
        };
      return { text: String(result.result || ""), calls, tools };
    },
    readTools: ["Read", "Grep", "Glob", "LS"],
    writeTools: ["Write", "Edit", "MultiEdit"],
  },
  // Codex in exec mode, in its read-only OS sandbox. It reads through shell commands, so the tool limit is the sandbox
  // (no writes, no network), not a list of tools, and it can read outside the named directories. Not tested here.
  codex: {
    tested: false,
    start: (opts, prompt, work, replyFile) => ({
      ...launch(opts, "codex"),
      args: [
        ...launch(opts, "codex").args,
        "exec",
        "--sandbox",
        opts.write.length ? "workspace-write" : "read-only",
        "--skip-git-repo-check",
        "--ephemeral",
        // Codex with a custom provider runs a model it does not know at reasoning effort "none": set it.
        "-c",
        `model_reasoning_effort="${effortOf(opts)}"`,
        // No subagents, browser, apps, image generation, goals, web search, or external tool servers.
        ...[
          "apps",
          "browser_use",
          "browser_use_external",
          "in_app_browser",
          "computer_use",
          "image_generation",
          "goals",
        ].flatMap((f) => ["--disable", f]),
        "-c",
        'web_search="disabled"',
        "-c",
        "mcp_servers={}",
        "-C",
        work,
        "--output-last-message",
        replyFile,
        "-m",
        modelOf(opts),
        prompt,
      ],
    }),
    reply: (_raw, replyFile) => {
      const text = fs.existsSync(replyFile) ? fs.readFileSync(replyFile, "utf8") : "";
      return text.trim() ? { text } : { error: agentReply.whyNoObject("", "findings", "agent") };
    },
    // The read-only sandbox does not limit reads: the self-test reports a read of its canary file and does not fail on
    // it (DELEGATION.md, `The limits of each agent`).
    readTools: null,
    writeTools: null,
    readsOutside: true,
  },
  // Antigravity CLI (`agy`) in headless stream-json mode: custom workspace agent removes write, web, browser, and
  // subagent tools; OS terminal sandbox mounts allowed directories read-only (read-write only for --write) with no
  // network; MCP servers and slash commands are disabled. No maintainer has run its self-test.
  agy: {
    tested: false,
    start: (opts, prompt, work) => {
      writeAgyAgent(work, opts);
      const base = launch(opts, "agy");
      return {
        cmd: base.cmd,
        args: [
          ...base.args,
          "--agent",
          AGENT,
          "--sandbox",
          "--disable-slash-commands",
          "--output-format",
          "stream-json",
          "--model",
          modelOf(opts),
          ...agyEffortArgs(opts),
          "--settings",
          JSON.stringify(agySettings(opts)),
          "-p",
          prompt,
        ],
      };
    },
    reply: (raw) => {
      /** @type {AgyEvent[]} */
      const events = jsonLines(raw);
      const calls = events
        .filter((e) => e.event === "step_update")
        .map((e) => {
          /** @type {AgyStep} */
          const step = asRecord(e.step_update);
          return step;
        })
        .filter((s) => s.step_type === "tool" && s.state && s.state !== "ACTIVE")
        .map((s) => {
          const info = asRecord(s.tool_info);
          return {
            tool: String(s.tool_name || info.name || ""),
            status: s.state === "DONE" && !info.error ? "completed" : "error",
            input: info.parameters,
          };
        });
      const resultEvent = events.filter((e) => e.event === "result" && isRecord(e.result)).pop();
      if (!resultEvent) return { error: "no result event (the agent did not finish)", calls };
      /** @type {AgyResult} */
      const res = asRecord(resultEvent.result);
      if (res.status !== "SUCCESS")
        return {
          error: `the agent run ended with an error (${sanitize.cleanText(res.error || res.status || "unknown", 80)})`,
          calls,
        };
      const text = String(res.response || "");
      if (!text.trim() && Array.isArray(res.denied_actions) && res.denied_actions.length) {
        const names = asRecords(res.denied_actions)
          .map((a) => a.action || a.display_name)
          .filter(Boolean)
          .join(", ");
        return {
          error: `the agent run ended with an error (permission denied in headless mode: ${sanitize.cleanText(names || "unknown", 60)})`,
          calls,
        };
      }
      // A refusal is text with no result object: the check of the reply (invalidReply) names it. The self-test reads
      // the step lines of the text, which can hold refusal words for a blocked step.
      return { text, calls };
    },
    readTools: ["run_command", "manage_task"],
    writeTools: ["write_to_file", "replace_file_content", "multi_replace_file_content", "write_file", "edit_file"],
    // The agent reads through `run_command`: a completed call does not show that the sandbox let a read through.
    shellTools: ["run_command"],
    // The sandbox mounts only the allowed directories, as the harness describes it; the canary probe decides.
    readsOutside: false,
  },
  // Keep the prompt off the command line: on Windows the entire command is limited to 32,767 characters.
  copilot: {
    tested: false,
    start: (opts, prompt) => {
      const base = launch(opts, "copilot");
      const addDirs = [...readDirs(opts), ...opts.write];
      // --available-tools removes every unlisted built-in, plugin, skill, subagent, and MCP tool from the model.
      // --allow-tool=read auto-approves reads inside the working directory and --add-dir directories (never outside).
      const tools = ["view", "grep", "rg", "glob", ...(opts.write.length ? ["edit", "create", "apply_patch"] : [])];
      const allow = [
        "read",
        ...opts.write.flatMap((d) => {
          const p = copilotRulePath(d);
          return [`write(${p})`, `write(${p}/**)`];
        }),
      ];
      const deny = [
        "shell",
        "url",
        "memory",
        ...(opts.write.length ? [] : ["write"]),
        ...opts.deny.flatMap((d) => {
          const p = copilotRulePath(d);
          return [`read(${p})`, `read(${p}/**)`];
        }),
      ];
      return {
        cmd: base.cmd,
        stdin: prompt,
        args: [
          ...base.args,
          "--output-format",
          "json",
          "--model",
          modelOf(opts),
          "--reasoning-effort",
          effortOf(opts),
          "--no-ask-user",
          "--no-color",
          "--no-auto-update",
          "--no-custom-instructions",
          "--disallow-temp-dir",
          "--disable-builtin-mcps",
          ...[...new Set(["computer-use", ...copilotMcpServers()])].flatMap((name) => ["--disable-mcp-server", name]),
          `--available-tools=${tools.join(",")}`,
          ...allow.map((r) => `--allow-tool=${r}`),
          ...deny.map((r) => `--deny-tool=${r}`),
          ...addDirs.flatMap((d) => ["--add-dir", d]),
        ],
        env: { COPILOT_AUTO_UPDATE: "false" },
      };
    },
    reply: (raw) => {
      const lines = jsonLines(raw);
      const replyEvents = lines.filter(agentReply.isCopilotEvent);
      if (!replyEvents.length) return { error: "no copilot events" };
      /** @type {CopilotEvent[]} */
      const events = lines;
      /** @type {Map<string, { tool: string, input: unknown }>} */
      const starts = new Map();
      /** @type {Map<string, string>} */
      const completed = new Map();
      for (const e of events) {
        if (e.agentId) continue;
        /** @type {CopilotData} */
        const data = asRecord(e.data);
        if (e.type === "assistant.message") {
          for (const r of asRecords(data.toolRequests)) {
            if (typeof r.toolCallId === "string" && !starts.has(r.toolCallId)) {
              starts.set(r.toolCallId, { tool: String(r.name || ""), input: r.arguments });
            }
          }
        } else if (e.type === "tool.execution_start" && typeof data.toolCallId === "string") {
          starts.set(data.toolCallId, { tool: String(data.toolName || ""), input: data.arguments });
        } else if (e.type === "tool.execution_complete" && typeof data.toolCallId === "string") {
          completed.set(data.toolCallId, data.success === true ? "completed" : "error");
        }
      }
      const calls = [...starts].map(([id, info]) => ({
        tool: info.tool,
        status: completed.get(id) ?? "error",
        input: info.input,
      }));
      return streamReply(() => agentReply.copilotReply(replyEvents, "agent"), calls);
    },
    readTools: ["view", "grep", "rg", "glob"],
    writeTools: ["edit", "create", "apply_patch"],
  },
  // Any agent command line. {prompt_file} (preferred), {prompt}, {model}, and {workdir} are replaced, quoted for the
  // shell. The standard output is the reply. The command must apply the limits of DELEGATION.md itself.
  command: {
    tested: false,
    start: (opts, prompt, work) => {
      if (!opts.command) throw new Error("--command is required");
      const promptFile = path.join(work, `prompt-${process.pid}-${Date.now()}.txt`);
      fs.writeFileSync(promptFile, prompt);
      const line = opts.command
        .replace(/\{prompt_file\}/g, shellQuote(promptFile))
        .replace(/\{prompt\}/g, shellQuote(prompt))
        .replace(/\{model\}/g, shellQuote(opts.model || ""))
        .replace(/\{effort\}/g, shellQuote(effortOf(opts)))
        .replace(/\{workdir\}/g, shellQuote(work));
      return { cmd: "/bin/sh", args: ["-c", line] };
    },
    reply: (raw) => {
      const text = fs.existsSync(raw) ? fs.readFileSync(raw, "utf8") : "";
      return text.trim() ? { text } : { error: agentReply.whyNoObject("", "findings", "agent") };
    },
    readTools: null,
    writeTools: null,
  },
};

/**
 * @param {string} name
 * @returns {name is HarnessName}
 */
const isHarnessName = (name) => Object.hasOwn(HARNESSES, name);

const AGY_EFFORT_SUFFIX = /(?:-(none|low|medium|high|xhigh|max)|\((none|low|medium|high|xhigh|max)\))$/i;

/**
 * `--effort` arguments for `agy`: omitted when `--model` already encodes an effort tier or takes none.
 * @param {Pick<Options, "model" | "effort">} opts
 */
function agyEffortArgs(opts) {
  if (opts.effort) return ["--effort", opts.effort];
  if (!opts.model || AGY_EFFORT_SUFFIX.test(opts.model) || /^(flash|flash_lite|pro)$|orchestrator/i.test(opts.model))
    return [];
  return ["--effort", DEFAULT_EFFORT];
}

/** @param {Pick<Options, "model" | "effort">} opts */
function agyRecordedEffort(opts) {
  if (opts.effort) return opts.effort;
  const model = opts.model ?? "";
  const tier = AGY_EFFORT_SUFFIX.exec(model);
  if (tier) return (tier[1] ?? tier[2] ?? "").toLowerCase();
  return /^(flash|flash_lite|pro)$|orchestrator/i.test(model) ? null : DEFAULT_EFFORT;
}

/**
 * The `--settings` JSON of an `agy` agent: OS sandbox on, read-only mounts for allowed directories, no network or MCP.
 * @param {Options} opts
 */
function agySettings(opts) {
  return {
    agentMode: "",
    toolPermission: "proceed-in-sandbox",
    enableTerminalSandbox: true,
    allowNonWorkspaceAccess: false,
    notifications: false,
    showTips: false,
    showFeedbackSurvey: false,
    trustedWorkspaces: [],
    permissions: {
      allow: [...readDirs(opts).map((d) => `read_file(${d})`), ...opts.write.map((d) => `write_file(${d})`)],
      ask: [],
      deny: [
        ...opts.deny.map((d) => `read_file(${d})`),
        ...(opts.write.length ? [] : ["write_file(*)"]),
        "read_url(*)",
        "execute_url(*)",
        "mcp(*)",
      ],
    },
  };
}

/**
 * Writes `<work>/.agents/agents/auditreader/agent.md` so `agy` exposes only `run_command` (plus write tools with `--write`).
 * @param {string} work
 * @param {Options} opts
 */
function writeAgyAgent(work, opts) {
  const dir = path.join(work, ".agents", "agents", AGENT);
  fs.mkdirSync(dir, { recursive: true });
  const tools = [
    "run_command",
    ...(opts.write.length ? ["write_to_file", "replace_file_content", "multi_replace_file_content"] : []),
  ];
  const content = `---\nname: ${AGENT}\ndescription: Read-only performance audit agent\nmainAgent: true\ntools:\n${tools.map((t) => `  - ${t}`).join("\n")}\n---\nRead-only performance audit reviewer.\n`;
  const target = path.join(dir, "agent.md");
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, target);
}

/**
 * The command and its first arguments: --launcher, or the default command of the harness.
 * @param {Options} opts
 * @param {string} fallback
 */
function launch(opts, fallback) {
  const [cmd = fallback, ...args] = (opts.launcher || fallback).split(/\s+/).filter(Boolean);
  return { cmd, args };
}

/**
 * The JSON objects of a JSON Lines file; every other line is skipped.
 * @param {string} file
 */
function jsonLines(file) {
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  return text.split("\n").map(agentReply.tryParse).filter(isRecord);
}

module.exports = {
  AGENT,
  HARNESSES,
  agentConfig,
  agyEffortArgs,
  agyRecordedEffort,
  agySettings,
  copilotMcpServers,
  effortOf,
  isHarnessName,
  opencodeArgs,
  opencodeEnv,
  opencodeMajor,
};
