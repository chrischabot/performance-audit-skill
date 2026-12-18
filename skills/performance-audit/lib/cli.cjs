"use strict";

/** The command-line contract every script shares: strict arguments, `--help`, and exit status 2 for a usage or input error. */

const { messageOf } = require("./errors.cjs");

const EXIT_USAGE = 2;

/**
 * @template {string} V
 * @template {string} L
 * @template {string} F
 * @typedef {object} ArgSpec
 * @property {readonly V[]} [values] options that take one value
 * @property {readonly L[]} [lists] options that take a value and can repeat
 * @property {readonly F[]} [flags] options without a value
 * @property {number} [positionals] how many bare arguments are accepted (default 0)
 */

/**
 * @template {string} V
 * @template {string} L
 * @template {string} F
 * @typedef {object} Args
 * @property {(name: V) => string | null} value
 * @property {(name: V) => string} required throws when the option is missing or empty
 * @property {(name: V, fallback: number, min?: number) => number} integer
 * @property {<const T extends string>(name: V, allowed: readonly T[], fallback: NoInfer<T>) => T} choice
 * @property {(name: L) => string[]} list
 * @property {(name: F) => boolean} flag
 * @property {string[]} positionals
 */

/**
 * Parses arguments strictly: an unknown option or a missing value throws.
 * @template {string} [V=never]
 * @template {string} [L=never]
 * @template {string} [F=never]
 * @param {readonly string[]} argv
 * @param {ArgSpec<V, L, F>} spec
 * @returns {Args<V, L, F>}
 */
function readArgs(argv, { values = [], lists = [], flags = [], positionals: maxPositionals = 0 }) {
  /** @type {Map<string, string>} */
  const single = new Map();
  /** @type {Map<string, string[]>} */
  const multi = new Map();
  /** @type {Set<string>} */
  const set = new Set();
  /** @type {string[]} */
  const positionals = [];
  const valueNames = new Set(/** @type {readonly string[]} */ (values));
  const listNames = new Set(/** @type {readonly string[]} */ (lists));
  const flagNames = new Set(/** @type {readonly string[]} */ (flags));
  /** @param {string | undefined} arg */
  const isOption = (arg) => arg !== undefined && (valueNames.has(arg) || listNames.has(arg) || flagNames.has(arg));

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (flagNames.has(arg)) {
      set.add(arg);
    } else if (valueNames.has(arg) || listNames.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || isOption(value)) throw new Error(`${arg} needs a value`);
      i += 1;
      if (valueNames.has(arg)) single.set(arg, value);
      else multi.set(arg, [...(multi.get(arg) ?? []), value]);
    } else if (!arg.startsWith("-") && positionals.length < maxPositionals) {
      positionals.push(arg);
    } else {
      const known = [...valueNames, ...listNames, ...flagNames].join(" ");
      throw new Error(`unknown argument ${arg}${known ? ` (known: ${known})` : ""}`);
    }
  }

  return {
    value: (name) => single.get(name) ?? null,
    required(name) {
      const value = single.get(name);
      if (!value) throw new Error(`${name} is required`);
      return value;
    },
    integer(name, fallback, min = 1) {
      const text = single.get(name);
      if (text === undefined) return fallback;
      if (!/^\d{1,12}$/.test(text) || Number(text) < min)
        throw new Error(`${name} must be ${min === 0 ? "a non-negative" : "a positive"} integer`);
      return Number(text);
    },
    choice(name, allowed, fallback) {
      const text = single.get(name);
      if (text === undefined) return fallback;
      const found = allowed.find((a) => a === text);
      if (found === undefined) throw new Error(`${name}: one of ${allowed.join(", ")}`);
      return found;
    },
    list: (name) => multi.get(name) ?? [],
    flag: (name) => set.has(name),
    positionals,
  };
}

/**
 * @template T
 * @typedef {{ name: string; usage: string; parse: (argv: string[]) => T }} Script
 */

/**
 * The options, or the exit status when there is nothing to run: the user asked for help, or an option is wrong.
 * @template T
 * @param {Script<T>} script
 * @param {string[]} argv
 * @returns {{ opts: T } | { exit: number }}
 */
function start({ name, usage, parse }, argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${usage.trim()}\n`);
    return { exit: 0 };
  }
  try {
    return { opts: parse(argv) };
  } catch (error) {
    return { exit: failed(name, error) };
  }
}

/**
 * @param {string} name
 * @param {unknown} error
 */
function failed(name, error) {
  process.stderr.write(`${name}: ${messageOf(error)}\n`);
  return EXIT_USAGE;
}

/**
 * Builds the `main` of a script. `run` returns the exit status; anything it throws is reported on one line.
 * @template T
 * @param {Script<T> & { run: (opts: T) => number }} script
 * @returns {(argv?: string[]) => number}
 */
function cliMain(script) {
  return (argv = process.argv.slice(2)) => {
    const started = start(script, argv);
    if ("exit" in started) return started.exit;
    try {
      return script.run(started.opts);
    } catch (error) {
      return failed(script.name, error);
    }
  };
}

/**
 * Like cliMain, for a script that waits for other processes.
 * @template T
 * @param {Script<T> & { run: (opts: T) => Promise<number> }} script
 * @returns {(argv?: string[]) => Promise<number>}
 */
function cliMainAsync(script) {
  return async (argv = process.argv.slice(2)) => {
    const started = start(script, argv);
    if ("exit" in started) return started.exit;
    try {
      return await script.run(started.opts);
    } catch (error) {
      return failed(script.name, error);
    }
  };
}

module.exports = { cliMain, cliMainAsync, readArgs };
