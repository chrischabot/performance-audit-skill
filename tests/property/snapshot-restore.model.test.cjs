"use strict";

const { after, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const fc = require("fast-check");
const snapshot = require("../../skills/performance-audit/apply/snapshot.cjs");

/** Paths the generated edits use: two committed files, two that start absent, one in a new directory. */
const FILES = ["src/a.js", "src/b.js", "bench/new.bench.js", "notes.txt", "src/deep/c.js"];

const edit = fc.oneof(
  fc.record({ op: fc.constant("write"), file: fc.constantFrom(...FILES), text: fc.string({ maxLength: 12 }) }),
  fc.record({ op: fc.constant("remove"), file: fc.constantFrom(...FILES) }),
  fc.record({ op: fc.constant("link"), file: fc.constantFrom(...FILES), to: fc.constantFrom("src/b.js", "gone") }),
  fc.record({ op: fc.constant("chmod"), file: fc.constantFrom(...FILES), mode: fc.constantFrom(0o755, 0o600) }),
  fc.record({ op: fc.constant("nested"), file: fc.constantFrom("tmp-clone", "src/vendored") }),
  fc.record({ op: fc.constant("stage"), file: fc.constantFrom(...FILES) }),
);
const batch = fc.record({
  targets: fc.uniqueArray(fc.constantFrom(...FILES), { minLength: 1, maxLength: 2 }),
  edits: fc.array(edit, { maxLength: 6 }),
  named: fc.uniqueArray(fc.constantFrom(...FILES), { maxLength: 2 }),
  end: fc.constantFrom("patch", "restore", "restore all"),
});

/** The index entries of the files that `wanted` accepts. */
const staged = (repo, wanted) =>
  git(repo, "ls-files", "-s")
    .toString("utf8")
    .split("\n")
    .filter((line) => line && wanted(line.split("\t")[1]));

const git = (repo, ...args) => execFileSync("git", ["-C", repo, ...args], { stdio: ["ignore", "pipe", "pipe"] });

function applyEdit(repo, e) {
  const full = path.join(repo, e.file);
  const stat = fs.lstatSync(full, { throwIfNoEntry: false });
  if (e.op === "write") {
    if (stat?.isSymbolicLink()) fs.unlinkSync(full);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, e.text);
  } else if (e.op === "remove") {
    if (stat) fs.unlinkSync(full);
  } else if (e.op === "link") {
    if (stat) fs.unlinkSync(full);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.symlinkSync(path.relative(path.dirname(full), path.join(repo, e.to)), full);
  } else if (e.op === "chmod") {
    if (stat?.isFile()) fs.chmodSync(full, e.mode);
  } else if (e.op === "nested") {
    fs.mkdirSync(full, { recursive: true });
    fs.writeFileSync(path.join(full, "file.txt"), "x");
    git(full, "init", "-q");
  } else if (stat) {
    git(repo, "add", "--", e.file);
  }
}

/** Every file of the working tree with what a user would lose: its kind, mode and content. */
function treeOf(repo) {
  const out = {};
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(repo, rel), { withFileTypes: true })) {
      const child = path.posix.join(rel, entry.name);
      if (entry.name === ".git") continue;
      const full = path.join(repo, child);
      if (entry.isDirectory()) {
        out[`${child}/`] = "dir";
        walk(child);
      } else if (entry.isSymbolicLink()) out[child] = `link:${fs.readlinkSync(full)}`;
      else out[child] = `file:${(fs.statSync(full).mode & 0o777).toString(8)}:${fs.readFileSync(full, "utf8")}`;
    }
  };
  walk("");
  return out;
}

let template;
/** A fresh copy of one committed repository: copying is faster than running git init for every case. */
function newRepo() {
  if (!template) {
    template = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-template-"));
    after(() => fs.rmSync(template, { recursive: true, force: true }));
    fs.mkdirSync(path.join(template, "src"));
    fs.writeFileSync(path.join(template, "src/a.js"), "a0\n");
    fs.writeFileSync(path.join(template, "src/b.js"), "b0\n");
    git(template, "init", "-q");
    git(template, "config", "user.email", "t@example.test");
    git(template, "config", "user.name", "t");
    git(template, "add", "-A");
    git(template, "commit", "-qm", "base");
  }
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-model-")));
  const repo = path.join(root, "repo");
  fs.cpSync(template, repo, { recursive: true });
  return { root, repo };
}

describe("snapshot.cjs save/restore against a model of the working tree", () => {
  it("puts back exactly the files of the batch, or with --all the whole tree, whatever else changed meanwhile", () => {
    fc.assert(
      fc.property(
        fc.array(edit, { maxLength: 4 }),
        fc.array(batch, { minLength: 1, maxLength: 3 }),
        (user, batches) => {
          const { root, repo } = newRepo();
          try {
            for (const e of user) applyEdit(repo, e);
            const plan = path.join(root, "apply", "apply-plan.json");
            fs.mkdirSync(path.dirname(plan));
            fs.writeFileSync(
              plan,
              JSON.stringify({
                plan_id: "p",
                batches: batches.map((b, i) => ({ batch_id: `a00${i}`, files: b.targets })),
              }),
            );
            batches.forEach((b, i) => {
              const opts = { plan, repo, batch: `a00${i}`, extra: b.named, all: b.end === "restore all" };
              const own = (f) => b.targets.includes(f) || b.named.includes(f);
              const before = treeOf(repo);
              const indexBefore = staged(repo, own);
              snapshot.saveSnapshot(opts);
              for (const e of b.edits) applyEdit(repo, e);
              const edited = treeOf(repo);
              const othersStaged = staged(repo, (f) => !own(f));
              const inNested = (f) => /^(tmp-clone|src\/vendored)\//.test(f);
              const gitView = (entry) => entry?.replace(/^file:(\d)\d\d:/, (_, owner) => `file:${Number(owner) & 1}:`);
              const changed = (wanted) =>
                [...new Set([...Object.keys(before), ...Object.keys(edited)])]
                  .filter((f) => !f.endsWith("/") && !inNested(f) && wanted(f))
                  .filter((f) => gitView(before[f]) !== gitView(edited[f]))
                  .sort();
              if (b.end === "patch") {
                const { changedFiles, others } = snapshot.savePatch(opts);
                assert.deepEqual([...changedFiles].sort(), changed(own), "the patch holds the files of the batch");
                for (const f of changed((x) => !own(x))) assert.ok(others.includes(f), `${f} is named as not included`);
              } else if (b.end === "restore") {
                snapshot.restoreSnapshot(opts);
                const restored = treeOf(repo);
                for (const f of FILES) {
                  if (own(f)) assert.equal(gitView(restored[f]), gitView(before[f]), `${f} is as it was at save`);
                  else assert.equal(restored[f], edited[f], `${f} belongs to someone else`);
                }
                assert.deepEqual(staged(repo, own), indexBefore);
                assert.deepEqual(
                  staged(repo, (f) => !own(f)),
                  othersStaged,
                );
              } else {
                snapshot.restoreSnapshot(opts);
                const restored = treeOf(repo);
                const isEmpty = (dir) => !Object.keys(edited).some((f) => f.startsWith(dir) && f !== dir);
                // git shows only the executable bit of a clean file, so other modes are kept for the saved files alone.
                const manifest = path.join(root, "apply/snapshots", opts.batch, "manifest.json");
                const saved = JSON.parse(fs.readFileSync(manifest, "utf8")).files;
                const files = (tree) =>
                  Object.fromEntries(
                    Object.entries(tree)
                      .filter(([f]) => !f.endsWith("/"))
                      .map(([f, entry]) => [f, f in saved ? entry : gitView(entry)]),
                  );
                assert.deepEqual(files(restored), files(before));
                // git does not see empty directories. One that held a new file when the batch was reverted may not stay.
                assert.deepEqual(
                  Object.keys(restored).filter((f) => !(f in before) && !isEmpty(f)),
                  [],
                );
              }
            });
          } finally {
            fs.rmSync(root, { recursive: true, force: true });
          }
        },
      ),
      { numRuns: Number(process.env.FC_RUNS || 40) },
    );
  });
});
