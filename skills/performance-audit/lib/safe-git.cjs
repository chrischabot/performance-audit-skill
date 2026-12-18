"use strict";

/**
 * Runs git safely on an audited repository without triggering repository-controlled
 * filter/diff/merge drivers, fsmonitor, hooks, external diff helpers, or lazy fetches.
 * Node built-ins only.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { codeOf } = require("./errors.cjs");

/** @typedef {[key: string, value: string]} ConfigEntry */

const LIMITS = { timeoutMs: 10 * 60 * 1000, prepareMs: 30 * 1000, overrides: 1000 };

const DRIVER_KEY = /^(filter|diff|merge)\.(.*)\.(clean|smudge|process|required|textconv|command|driver)$/s;

/** @type {Record<string, string[]>} */
const DRIVER_KEYS = { filter: ["clean", "smudge", "process"], diff: ["textconv", "command"], merge: ["driver"] };

const NO_DIFF_DRIVERS = ["--no-ext-diff", "--no-textconv", "--no-color"];

const START_ERRORS = /^(EPERM|EACCES|ENOENT|EAGAIN)$/;

/** @type {ConfigEntry[]} */
const FIXED_CONFIG = [
  ["core.fsmonitor", "false"],
  ["core.hooksPath", os.devNull],
  ["diff.external", ""],
  ["log.showSignature", "false"],
  ["diff.submodule", "short"],
  ["submodule.recurse", "false"],
  ["protocol.allow", "never"],
];

const FIXED_ENV = {
  GIT_PAGER: "cat",
  PAGER: "cat",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_ALLOW_PROTOCOL: "",
  GIT_NO_LAZY_FETCH: "1",
};

class GitRefused extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.code = "EGITREFUSED";
  }
}

/** @param {unknown} error */
function rethrowRefused(error) {
  if (error instanceof GitRefused) throw error;
}

/** @type {Map<string, ConfigEntry[] | GitRefused>} */
const prepared = new Map();

/** @param {string} p */
function realOrNull(p) {
  try {
    return fs.realpathSync.native(p);
  } catch (_) {
    return null;
  }
}

/**
 * @param {string} a
 * @param {string} b
 */
const samePath = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

/** @param {string} dir */
function discoveryRoot(dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    try {
      fs.lstatSync(path.join(d, ".git"));
      return d;
    } catch (_) {
      /* go up */
    }
    if (path.dirname(d) === d) return null;
  }
}

/**
 * @param {NodeJS.ProcessEnv} base
 * @param {ConfigEntry[]} config
 * @returns {NodeJS.ProcessEnv}
 */
function configEnv(base, config) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...base, ...FIXED_ENV };
  let n = /^\d+$/.test(base.GIT_CONFIG_COUNT || "") ? Number(base.GIT_CONFIG_COUNT) : 0;
  for (const [key, value] of config) {
    env[`GIT_CONFIG_KEY_${n}`] = key;
    env[`GIT_CONFIG_VALUE_${n}`] = value;
    n += 1;
  }
  env.GIT_CONFIG_COUNT = String(n);
  return env;
}

/**
 * @param {string} repo
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 */
const run = (repo, args, env) =>
  execFileSync("git", ["-C", repo, ...args], {
    env,
    stdio: ["ignore", "pipe", "ignore"],
    timeout: LIMITS.prepareMs,
    maxBuffer: 64 * 1024 * 1024,
  });

/** @param {unknown} error */
const timedOut = (error) =>
  codeOf(error) === "ETIMEDOUT" || Boolean(error instanceof Error && "signal" in error && error.signal);

const slow = () =>
  new GitRefused(
    `git refused: git did not answer in ${LIMITS.prepareMs / 1000} s (an include.path in the repository configuration can name a FIFO); audit a fresh clone`,
  );

/**
 * @param {string} repo
 * @param {NodeJS.ProcessEnv} env
 */
function driverOverrides(repo, env) {
  /** @type {[scope: string, item: string][]} */
  let entries;
  try {
    const items = run(repo, ["config", "--list", "-z", "--show-scope"], env).toString("utf8").split("\0");
    entries = [];
    for (let i = 0; i + 1 < items.length; i += 2) entries.push([items[i] ?? "", items[i + 1] ?? ""]);
  } catch (error) {
    if (START_ERRORS.test(codeOf(error))) throw error;
    if (timedOut(error)) throw slow();
    try {
      entries = run(repo, ["config", "--list", "-z"], env)
        .toString("utf8")
        .split("\0")
        .map((item) => /** @type {[string, string]} */ (["unknown", item]));
    } catch (again) {
      if (START_ERRORS.test(codeOf(again))) throw again;
      throw timedOut(again)
        ? slow()
        : new GitRefused(
            "git refused: git cannot list the repository configuration, so its filter and diff drivers cannot be turned off; audit a fresh clone",
          );
    }
  }
  /** @type {Record<string, Set<string>>} */
  const names = { filter: new Set(), diff: new Set(), merge: new Set() };
  for (const [scope, item] of entries) {
    const [, section = "", name = ""] = DRIVER_KEY.exec(item.split("\n", 1)[0] ?? "") ?? [];
    if (scope !== "global" && scope !== "system" && scope !== "command") names[section]?.add(name);
  }
  /** @type {ConfigEntry[]} */
  const overrides = [];
  for (const [section, set] of Object.entries(names)) {
    for (const name of set) {
      for (const key of DRIVER_KEYS[section] ?? []) overrides.push([`${section}.${name}.${key}`, ""]);
      if (section === "filter") overrides.push([`filter.${name}.required`, "false"]);
    }
  }
  if (overrides.length > LIMITS.overrides)
    throw new GitRefused(
      `git refused: the repository configuration names more than ${LIMITS.overrides} driver settings to turn off; audit a fresh clone`,
    );
  return overrides;
}

/**
 * @param {string} key
 * @param {NodeJS.ProcessEnv} base
 */
function worktreeRefusal(key, base) {
  let top = null;
  try {
    top = run(key, ["rev-parse", "--show-toplevel"], base)
      .toString("utf8")
      .replace(/\r?\n$/, "");
  } catch (error) {
    if (START_ERRORS.test(codeOf(error))) throw error;
    if (timedOut(error)) return slow();
    return null;
  }
  if (!top) return null;
  const real = realOrNull(key);
  const root = real && discoveryRoot(real);
  const realTop = realOrNull(top);
  if (!root)
    return new GitRefused(
      `git refused: ${key} is a git directory with no .git entry, and its core.worktree points to ${top}; audit a fresh clone`,
    );
  if (!realTop || !samePath(realTop, root))
    return new GitRefused(
      `git refused: the repository's core.worktree points outside it (${root} has the work tree ${top}); audit a fresh clone`,
    );
  return null;
}

/** @param {string} repo */
function prepare(repo) {
  const key = path.resolve(repo);
  const known = prepared.get(key);
  if (known) return known;
  if (!fs.existsSync(key)) return FIXED_CONFIG;
  const base = configEnv(process.env, FIXED_CONFIG);
  /** @type {ConfigEntry[] | GitRefused | null} */
  let result = worktreeRefusal(key, base);
  if (!result) {
    try {
      result = [...FIXED_CONFIG, ...driverOverrides(key, base)];
    } catch (error) {
      if (!(error instanceof GitRefused)) throw error;
      result = error;
    }
  }
  prepared.set(key, result);
  return result;
}

/**
 * Runs one git command on the audited repository with every repository-controlled program turned off.
 * @param {string} repo
 * @param {string[]} args
 * @param {import("node:child_process").ExecFileSyncOptions & { config?: ConfigEntry[] }} [options]
 * @returns {Buffer}
 */
function gitTarget(repo, args, options = {}) {
  const config = prepare(repo);
  if (config instanceof GitRefused) throw config;
  const [command, ...rest] = args;
  let full = args;
  if (command === "diff") full = [command, ...NO_DIFF_DRIVERS, "--ignore-submodules=dirty", ...rest];
  else if (command === "show" || command === "log") full = [command, ...NO_DIFF_DRIVERS, ...rest];
  const { env: extra, config: own, ...execOptions } = options;
  try {
    const out = execFileSync("git", ["-C", path.resolve(repo), ...full], {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: LIMITS.timeoutMs,
      ...execOptions,
      env: { ...configEnv(process.env, [...(own || []), ...config]), ...(extra || {}) },
    });
    return Buffer.isBuffer(out) ? out : Buffer.from(out);
  } catch (error) {
    if (codeOf(error) === "E2BIG")
      throw new GitRefused(
        "git refused: the repository configuration needs more overrides than the environment can hold; audit a fresh clone",
      );
    throw error;
  }
}

module.exports = {
  GitRefused,
  gitTarget,
  rethrowRefused,
};
