"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "../..");
const SKILL = path.join(ROOT, "skills/performance-audit");
const tracked = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT })
  .toString("utf8")
  .split("\0")
  .filter((f) => f && fs.existsSync(path.join(ROOT, f)) && !/^(tests|evals\/cases)\//.test(f));
const docs = tracked.filter((f) => /\.(md|ya?ml)$/.test(f));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

/** Shell commands with their line continuations joined. */
const commands = (text) =>
  text
    .replace(/\\\n\s*/g, " ")
    .split("\n")
    .flatMap((line) => line.split(/&&|\|\||(?<!<[^>]*)\|(?![^<]*>)|;/))
    .filter((c) => /\bnode\s+\S*\.cjs/.test(c));

function scriptOf(command) {
  const name = /\bnode\s+"?(\S+?\.cjs)/.exec(command)[1].replace(/^["']|["']$/g, "");
  const tail = name.replace(/^.*?(?:SKILL(?:_DIR)?\}?|DIR\}?|performance-audit)"?\//, "");
  return [path.join(SKILL, tail), path.join(ROOT, tail)].find((f) => fs.existsSync(f)) ?? null;
}

describe("documentation matches the scripts", () => {
  it("links only to files that exist", () => {
    const broken = docs.flatMap((doc) =>
      [...read(doc).matchAll(/\]\((?!https?:|mailto:|#)([^)#\s]+)(?:#[^)]*)?\)/g)]
        .map((m) => m[1])
        .filter((link) => !fs.existsSync(path.join(ROOT, path.dirname(doc), link)))
        .map((link) => `${doc} -> ${link}`),
    );
    assert.deepEqual(broken, []);
  });

  it("shows only commands whose script and options exist", () => {
    const problems = [];
    let checked = 0;
    for (const doc of docs)
      for (const command of commands(read(doc))) {
        const script = scriptOf(command);
        if (!script) {
          problems.push(`${doc}: no such script: ${command.trim()}`);
          continue;
        }
        checked += 1;
        // An option exists when the source of the script names it as a string or documents it in its --help text.
        const source = fs.readFileSync(script, "utf8");
        const own = command.slice(command.indexOf(".cjs")).split(" -- ")[0];
        for (const [option] of own.matchAll(/(?<=[\s[])--[a-z][a-z-]*/g))
          if (!new RegExp(`["'\\s]${option}["'\\s<\\]]`).test(source))
            problems.push(`${doc}: ${path.basename(script)} has no ${option}`);
      }
    assert.deepEqual(problems, []);
    assert.ok(checked > 25, `only ${checked} commands were found`);
  });

  it("names no option in prose that no script reads", () => {
    /** Options of other programs that the documents mention. */
    const foreign = new Set(["--build-arg", "--cap-drop", "--cpu-prof", "--heap-prof", "--skill"]);
    const sources = tracked
      .filter((f) => f.endsWith(".cjs"))
      .map(read)
      .join("\n");
    const unknown = docs.flatMap((doc) =>
      [...read(doc).matchAll(/(?<=[\s`"([])--[a-z][a-z0-9-]+/g)]
        .map((m) => m[0])
        .filter((o) => doc.endsWith(".md") && !foreign.has(o) && !new RegExp(`["'\\s]${o}["'\\s\\]]`).test(sources))
        .map((o) => `${doc}: ${o}`),
    );
    assert.deepEqual(unknown, []);
  });

  it("answers --help with every option that the script reads", () => {
    const scripts = tracked.filter((f) => f.endsWith(".cjs") && read(f).includes("cliMain({"));
    assert.ok(scripts.length >= 13);
    for (const rel of scripts) {
      const help = execFileSync(process.execPath, [path.join(ROOT, rel), "--help"], { encoding: "utf8" });
      const spec = /readArgs\([\s\S]*?\{([\s\S]*?)\}\)/.exec(read(rel))?.[1] ?? "";
      const missing = [...spec.matchAll(/"(--[a-z-]+)"/g)].map((m) => m[1]).filter((o) => !help.includes(o));
      assert.deepEqual(missing, [], `${rel} --help`);
    }
  });

  it("names every script of the skill in the feature map", () => {
    const map = read("docs/feature-map.md");
    const scripts = tracked.filter(
      (f) => f.startsWith("skills/") && f.endsWith(".cjs") && read(f).includes("require.main"),
    );
    assert.deepEqual(
      scripts.filter((f) => !map.includes(path.basename(f))),
      [],
    );
  });
});
