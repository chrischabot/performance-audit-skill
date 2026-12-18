#!/usr/bin/env node
"use strict";

/**
 * Saves the working tree before an optimisation batch, puts the files of the batch back when it is reverted, and
 * records a patch when it is kept. `--batch all` does it for every batch of the plan.
 *
 * The files of a batch are its files in the plan, the `other_files` of its result, and those named with --extra.
 *
 * Other people and agents can work in the same checkout during a batch. So `restore` and `patch` touch only the files
 * of the batch and those named with --extra, and list every other path that changed since the save. With --all,
 * `restore` puts the whole tree back, which also removes what others did in the meantime.
 *
 * Files that git ignores (build output, caches) are neither saved nor restored.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { cliMain, readArgs } = require("../lib/cli.cjs");
const { hasParentTraversal } = require("../lib/finding-rules.cjs");
const { gitTarget, rethrowRefused } = require("../lib/safe-git.cjs");

/** @typedef {{ kind: "absent" } | { kind: "file"; sha256: string; mode: number } | { kind: "link"; target: string } | { kind: "other" }} Entry */
/** @typedef {Entry & { backup?: string }} SavedEntry */
/** @typedef {{ head: string | null; index: string | null; dirty: string[]; untracked: string[] }} GitState */
/** @typedef {{ version: 2; plan_id: string | null; batch_id: string; saved_at: string; is_git: boolean; head: string | null; has_index: boolean; batch_files: string[]; files: Record<string, SavedEntry> }} Manifest */
/** @typedef {{ plan: string; batch: string; repo: string; extra: string[]; all?: boolean }} SnapshotOptions */

const ACTIONS = /** @type {const} */ (["save", "restore", "patch"]);
const ALL_BATCHES = "all";
const GIT_BUFFER = { maxBuffer: 256 * 1024 * 1024 };

/** @param {string[]} argv */
function parseArgs(argv) {
  const args = readArgs(argv, {
    values: ["--plan", "--batch", "--repo", "--action"],
    lists: ["--extra"],
    flags: ["--all"],
  });
  args.required("--action");
  return {
    plan: path.resolve(args.required("--plan")),
    batch: args.required("--batch"),
    repo: path.resolve(args.required("--repo")),
    action: args.choice("--action", ACTIONS, "save"),
    extra: args.list("--extra"),
    all: args.flag("--all"),
  };
}

/** @param {Buffer} data */
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

/**
 * What git sees of the working tree, or null outside a git checkout.
 * @param {string} repo
 * @returns {GitState | null}
 */
function gitState(repo) {
  let index;
  try {
    const answer = gitTarget(repo, ["rev-parse", "--is-inside-work-tree", "--git-path", "index"]).toString("utf8");
    const [inside, indexPath = ""] = answer.trimEnd().split("\n");
    if (inside !== "true") return null;
    index = path.resolve(repo, indexPath);
  } catch (error) {
    rethrowRefused(error);
    return null;
  }
  /** @type {GitState} */
  const state = { head: null, index: fs.existsSync(index) ? index : null, dirty: [], untracked: [] };
  const args = ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--no-renames"];
  for (const record of gitTarget(repo, args, GIT_BUFFER).toString("utf8").split("\0")) {
    const oid = /^# branch\.oid ([0-9a-f]+)$/.exec(record)?.[1];
    if (oid) state.head = oid;
    // Changed: 8 fields before the path. Unmerged: 10.
    else if (record.startsWith("1 ")) state.dirty.push(record.split(" ").slice(8).join(" "));
    else if (record.startsWith("u ")) state.dirty.push(record.split(" ").slice(10).join(" "));
    else if (record.startsWith("? ")) state.untracked.push(record.slice(2));
  }
  return state;
}

/**
 * A repository-relative path that cannot reach outside the repository, also not through a linked directory.
 * @param {string} repo
 * @param {string} rel
 */
function safePath(repo, rel) {
  const clean = rel.replace(/^\.\//, "");
  if (!clean || path.isAbsolute(clean) || hasParentTraversal(clean)) throw new Error(`unsafe relative path "${rel}"`);
  const parts = clean.split("/");
  for (let i = 1; i < parts.length; i += 1) {
    const parent = path.join(repo, ...parts.slice(0, i));
    if (fs.lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error(`"${clean}" is inside the symbolic link ${parts.slice(0, i).join("/")}`);
  }
  return clean;
}

/**
 * @param {string} full
 * @returns {Entry}
 */
function readEntry(full) {
  const stat = fs.lstatSync(full, { throwIfNoEntry: false });
  if (!stat) return { kind: "absent" };
  if (stat.isSymbolicLink()) return { kind: "link", target: fs.readlinkSync(full) };
  // A nested git repository is listed by git as one directory: it is left alone.
  if (!stat.isFile()) return { kind: "other" };
  return { kind: "file", sha256: sha256(fs.readFileSync(full)), mode: stat.mode & 0o777 };
}

/**
 * @param {Entry} a
 * @param {Entry} b
 */
function sameEntry(a, b) {
  if (a.kind === "file" && b.kind === "file") return a.sha256 === b.sha256 && a.mode === b.mode;
  if (a.kind === "link" && b.kind === "link") return a.target === b.target;
  return a.kind === b.kind;
}

/**
 * Like sameEntry, but of the file mode it compares only whether the file is executable: a patch holds nothing else.
 * @param {Entry} a
 * @param {Entry} b
 */
const sameForGit = (a, b) =>
  a.kind === "file" && b.kind === "file"
    ? a.sha256 === b.sha256 && (a.mode & 0o100) === (b.mode & 0o100)
    : sameEntry(a, b);

/**
 * Puts one path into the state of `entry`. The old path is removed first, so nothing is written through a link.
 * @param {string} full
 * @param {Entry} entry
 * @param {Buffer | null} data
 */
function writeEntry(full, entry, data) {
  if (entry.kind === "other") return;
  fs.rmSync(full, { recursive: true, force: true });
  if (entry.kind === "absent") return;
  fs.mkdirSync(path.dirname(full), { recursive: true });
  if (entry.kind === "link") fs.symlinkSync(entry.target, full);
  else {
    fs.writeFileSync(full, data ?? "");
    fs.chmodSync(full, entry.mode);
  }
}

/** @param {SnapshotOptions} opts */
const snapshotDir = (opts) => path.join(path.dirname(opts.plan), "snapshots", opts.batch);

/** @param {SnapshotOptions} opts */
function saveSnapshot(opts) {
  /** @type {import("../lib/types").ApplyPlan} */
  const plan = JSON.parse(fs.readFileSync(opts.plan, "utf8"));
  const batch = plan.batches.find((b) => b.batch_id === opts.batch);
  if (!batch) throw new Error(`batch "${opts.batch}" is not in ${opts.plan}`);
  const state = gitState(opts.repo);
  const paths = [...batch.files, ...opts.extra, ...(state?.dirty ?? []), ...(state?.untracked ?? [])];

  const dir = snapshotDir(opts);
  const backups = path.join(dir, "files");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(backups, { recursive: true });

  /** @type {Record<string, SavedEntry>} */
  const files = {};
  for (const rel of new Set(paths.map((p) => safePath(opts.repo, p)))) {
    const full = path.join(opts.repo, rel);
    const entry = readEntry(full);
    files[rel] = entry;
    if (entry.kind !== "file") continue;
    const backup = `${String(Object.keys(files).length).padStart(5, "0")}.bin`;
    fs.copyFileSync(full, path.join(backups, backup), fs.constants.COPYFILE_FICLONE);
    files[rel] = { ...entry, backup };
  }
  if (state?.index) fs.copyFileSync(state.index, path.join(dir, "index"));

  /** @type {Manifest} */
  const manifest = {
    version: 2,
    plan_id: plan.plan_id,
    batch_id: opts.batch,
    saved_at: new Date().toISOString(),
    is_git: state !== null,
    head: state?.head ?? null,
    has_index: Boolean(state?.index),
    batch_files: [...batch.files, ...opts.extra].map((f) => safePath(opts.repo, f)),
    files,
  };
  fs.writeFileSync(path.join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return { saved: Object.keys(files).length, isGit: manifest.is_git };
}

/**
 * @param {SnapshotOptions} opts
 * @returns {Manifest}
 */
function readManifest(opts) {
  const file = path.join(snapshotDir(opts), "manifest.json");
  if (!fs.existsSync(file))
    throw new Error(`no saved snapshot for batch "${opts.batch}": run --action save before editing`);
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  // Older versions did not record which files belong to the batch, so a restore would change nothing and look done.
  if (manifest?.version !== 2 || !Array.isArray(manifest.batch_files))
    throw new Error(
      `an older version of this skill saved batch "${opts.batch}", and this one cannot restore it. ${file} names the saved copy of each file: copy back only the files of this batch`,
    );
  return manifest;
}

/**
 * The git state now, after checking that the batch did not commit: a snapshot cannot undo a commit.
 * @param {SnapshotOptions} opts
 * @param {Manifest} manifest
 */
function stateSinceSave(opts, manifest) {
  if (!manifest.is_git) return null;
  const state = gitState(opts.repo);
  if (!state) throw new Error(`${opts.repo} is no longer a git checkout`);
  if (state.head !== manifest.head)
    throw new Error(
      `HEAD moved from ${manifest.head ?? "no commit"} to ${state.head ?? "no commit"} during batch ${opts.batch}: a batch must not commit. Move HEAD back (git reset --soft ${manifest.head ?? "<commit>"}), then run this again`,
    );
  return state;
}

/**
 * Removes the directories that held only a file of the reverted batch. git does not track them, and a build tool can
 * still pick them up.
 * @param {string} repo
 * @param {string} rel
 */
function removeEmptyParents(repo, rel) {
  for (let dir = path.dirname(rel); dir !== "."; dir = path.dirname(dir)) {
    const full = path.join(repo, dir);
    if (!fs.existsSync(full) || fs.readdirSync(full).length) return;
    fs.rmdirSync(full);
  }
}

/**
 * The files outside the plan that the result of the batch says it changed.
 * @param {SnapshotOptions} opts
 * @returns {string[]}
 */
function declaredFiles(opts) {
  const file = path.join(path.dirname(opts.plan), "results", `${opts.batch}.json`);
  if (!fs.existsSync(file)) return [];
  const { other_files: others } = JSON.parse(fs.readFileSync(file, "utf8"));
  return others && typeof others === "object" ? Object.keys(others) : [];
}

/**
 * The paths that belong to the batch, and the paths outside it that changed since the save.
 * @param {SnapshotOptions} opts
 * @param {Manifest} manifest
 */
function batchScope(opts, manifest) {
  const named = [...declaredFiles(opts), ...opts.extra].map((f) => safePath(opts.repo, f));
  const own = new Set([...manifest.batch_files, ...named]);
  const state = manifest.is_git ? gitState(opts.repo) : null;
  const seen = new Set([...Object.keys(manifest.files), ...(state?.dirty ?? []), ...(state?.untracked ?? [])]);
  const others = [...seen].filter((rel) => {
    if (own.has(rel)) return false;
    const saved = manifest.files[rel];
    return !saved || !sameEntry(readEntry(path.join(opts.repo, rel)), saved);
  });
  return { own: [...own], others: others.sort(), state };
}

/**
 * Gives paths the entries that they had in the saved index, and leaves what others staged alone.
 * @param {SnapshotOptions} opts
 * @param {Manifest} manifest
 * @param {string[]} paths
 */
function restoreIndexEntries(opts, manifest, paths) {
  if (!manifest.has_index || !paths.length) return;
  const env = { GIT_INDEX_FILE: path.join(snapshotDir(opts), "index") };
  const list = (/** @type {{ env?: Record<string, string> }} */ options) =>
    gitTarget(opts.repo, ["--literal-pathspecs", "ls-files", "-s", "-z", "--", ...paths], options).toString("utf8");
  const saved = list({ env });
  if (saved === list({})) return;
  const remove = paths.map((rel) => `0 ${"0".repeat(40)}\t${rel}\0`).join("");
  gitTarget(opts.repo, ["update-index", "-z", "--index-info"], {
    input: remove + saved,
    stdio: ["pipe", "pipe", "ignore"],
  });
}

/**
 * Puts the files of the batch back, and nothing else.
 * @param {SnapshotOptions} opts
 */
function restoreBatch(opts) {
  const manifest = readManifest(opts);
  const { own, others } = batchScope(opts, manifest);
  /** @type {string[]} */
  const restored = [];
  /** @type {string[]} */
  const removed = [];
  for (const rel of own) {
    const full = path.join(opts.repo, safePath(opts.repo, rel));
    const { entry, data } = contentAtSave(opts, manifest, rel);
    // An unchanged file keeps its modification time, so a build tool does not compile it again.
    const same = manifest.files[rel] ? sameEntry : sameForGit;
    if (same(readEntry(full), entry)) continue;
    writeEntry(full, entry, data);
    if (entry.kind === "absent") removeEmptyParents(opts.repo, rel);
    (entry.kind === "absent" ? removed : restored).push(rel);
  }
  restoreIndexEntries(opts, manifest, own);
  return { restored, removed, others };
}

/**
 * Puts the whole working tree back, and removes every path that is new since the save.
 * @param {SnapshotOptions} opts
 */
function restoreAll(opts) {
  const manifest = readManifest(opts);
  const before = stateSinceSave(opts, manifest);
  const dir = snapshotDir(opts);
  const saved = new Map(Object.entries(manifest.files));
  /** @type {string[]} */
  const restored = [];
  /** @type {string[]} */
  const removed = [];

  // With the saved index back, a path outside the snapshot is either unchanged, or it was clean and the index has it,
  // or it is new. New paths go first: one of them can be a link or a file where a saved path needs a directory.
  if (before?.index && manifest.has_index) fs.copyFileSync(path.join(dir, "index"), before.index);
  const state = before && gitState(opts.repo);
  for (const rel of state?.untracked ?? []) {
    if (saved.has(rel)) continue;
    // git names a new nested repository as one directory, with a slash at the end.
    const clean = safePath(opts.repo, rel.replace(/\/$/, ""));
    fs.rmSync(path.join(opts.repo, clean), { recursive: true, force: true });
    removeEmptyParents(opts.repo, clean);
    removed.push(rel);
  }
  for (const [rel, entry] of saved) {
    const full = path.join(opts.repo, safePath(opts.repo, rel));
    if (sameEntry(readEntry(full), entry)) continue;
    writeEntry(full, entry, contentAtSave(opts, manifest, rel).data);
    if (entry.kind === "absent") removeEmptyParents(opts.repo, rel);
    (entry.kind === "absent" ? removed : restored).push(rel);
  }
  const wasClean = (state?.dirty ?? []).filter((rel) => !saved.has(rel));
  for (const rel of wasClean) {
    fs.rmSync(path.join(opts.repo, safePath(opts.repo, rel)), { recursive: true, force: true });
    gitTarget(opts.repo, ["checkout-index", "--force", "--", rel]);
    restored.push(rel);
  }

  const wrong = [...saved].filter(([rel, entry]) => !sameEntry(readEntry(path.join(opts.repo, rel)), entry));
  const after = before && gitState(opts.repo);
  const extra = [...(after?.dirty ?? []), ...(after?.untracked ?? [])].filter((rel) => !saved.has(rel));
  if (wrong.length || extra.length)
    throw new Error(
      `restore of batch ${opts.batch} is not complete: ${[...wrong.map(([rel]) => rel), ...extra].join(", ")} still differ; the saved copies are in ${path.join(dir, "files")}`,
    );
  return { restored, removed, others: /** @type {string[]} */ ([]) };
}

/** @param {SnapshotOptions} opts */
const restoreSnapshot = (opts) => (opts.all ? restoreAll(opts) : restoreBatch(opts));

/**
 * The bytes a path had at save. A path outside the snapshot was unchanged from the commit of that time.
 * @param {SnapshotOptions} opts
 * @param {Manifest} manifest
 * @param {string} rel
 * @returns {{ entry: Entry; data: Buffer | null }}
 */
function contentAtSave(opts, manifest, rel) {
  const saved = manifest.files[rel];
  if (saved) {
    const data = saved.backup ? fs.readFileSync(path.join(snapshotDir(opts), "files", saved.backup)) : null;
    return { entry: saved, data };
  }
  if (!manifest.head) return { entry: { kind: "absent" }, data: null };
  const [mode = ""] = gitTarget(opts.repo, ["ls-tree", manifest.head, "--", rel]).toString("utf8").split(" ", 1);
  if (!mode) return { entry: { kind: "absent" }, data: null };
  const data = gitTarget(opts.repo, ["show", `${manifest.head}:${rel}`], GIT_BUFFER);
  if (mode === "120000") return { entry: { kind: "link", target: data.toString("utf8") }, data: null };
  return { entry: { kind: "file", sha256: sha256(data), mode: mode === "100755" ? 0o755 : 0o644 }, data };
}

/**
 * Records what the batch changed: a patch that `git apply -R` can undo, and the hash of each changed file.
 * @param {SnapshotOptions} opts
 */
function savePatch(opts) {
  const manifest = readManifest(opts);
  const { own, others } = batchScope(opts, manifest);
  const dir = snapshotDir(opts);
  const trees = path.join(dir, "trees");
  fs.rmSync(trees, { recursive: true, force: true });
  for (const side of ["a", "b"]) fs.mkdirSync(path.join(trees, side), { recursive: true });

  /** @type {string[]} */
  const changedFiles = [];
  /** @type {Record<string, string>} */
  const postHashes = {};
  for (const rel of own.sort()) {
    const full = path.join(opts.repo, safePath(opts.repo, rel));
    const now = readEntry(full);
    const { entry: then, data } = contentAtSave(opts, manifest, rel);
    // A nested repository keeps its own history: it is not part of the patch.
    if (now.kind === "other" || sameForGit(now, then)) continue;
    changedFiles.push(rel);
    if (now.kind === "file") postHashes[rel] = now.sha256;
    putInTree(path.join(trees, "a", rel), then, data);
    putInTree(path.join(trees, "b", rel), now, now.kind === "file" ? fs.readFileSync(full) : null);
  }

  const patchFile = path.join(path.dirname(opts.plan), "patches", `${opts.batch}.patch`);
  fs.mkdirSync(path.dirname(patchFile), { recursive: true });
  fs.writeFileSync(patchFile, changedFiles.length ? diffTrees(trees) : "");
  fs.rmSync(trees, { recursive: true, force: true });
  fs.writeFileSync(
    path.join(dir, "post-batch.json"),
    `${JSON.stringify({ batch_id: opts.batch, saved_at: new Date().toISOString(), changed_files: changedFiles, post_hashes: postHashes }, null, 2)}\n`,
  );
  return { patchFile, changedFiles, postHashes, others };
}

/**
 * @param {string} full
 * @param {Entry} entry
 * @param {Buffer | null} data
 */
function putInTree(full, entry, data) {
  if (entry.kind !== "file" && entry.kind !== "link") return;
  fs.mkdirSync(path.dirname(full), { recursive: true });
  if (entry.kind === "link") fs.symlinkSync(entry.target, full);
  else fs.writeFileSync(full, data ?? "", { mode: entry.mode });
}

/** @param {string} trees */
function diffTrees(trees) {
  try {
    return gitTarget(trees, ["diff", "--no-index", "--no-prefix", "--binary", "a", "b"], GIT_BUFFER);
  } catch (error) {
    // Exit status 1 means that the trees differ.
    if (
      error instanceof Error &&
      "status" in error &&
      error.status === 1 &&
      "stdout" in error &&
      Buffer.isBuffer(error.stdout)
    )
      return error.stdout;
    throw error;
  }
}

const SHOWN_OTHERS = 20;

/**
 * Names the changes that the batch does not own: a forgotten --extra, or the work of someone else.
 * @param {string[]} others
 */
function reportOthers(others) {
  if (!others.length) return;
  const more = others.length > SHOWN_OTHERS ? ` and ${others.length - SHOWN_OTHERS} more` : "";
  process.stderr.write(
    `snapshot: ${others.length} other path(s) changed since the save and were left alone: ${others.slice(0, SHOWN_OTHERS).join(", ")}${more}. If this batch changed one of them (a test, a guard), run this again with --extra <path> for each.\n`,
  );
}

/** @param {ReturnType<typeof parseArgs>} opts */
function run(opts) {
  if (opts.batch !== ALL_BATCHES) {
    reportOthers(runBatch(opts));
    return 0;
  }
  if (opts.extra.length) throw new Error("--extra belongs to one batch: name the file in other_files of its result");
  /** @type {import("../lib/types").ApplyPlan} */
  const plan = JSON.parse(fs.readFileSync(opts.plan, "utf8"));
  // A path that one batch left alone can belong to another one.
  const others = plan.batches.map((b) => runBatch({ ...opts, batch: b.batch_id }));
  reportOthers((others[0] ?? []).filter((rel) => others.every((list) => list.includes(rel))));
  return 0;
}

/**
 * @param {ReturnType<typeof parseArgs>} opts
 * @returns {string[]} the paths that changed since the save and do not belong to the batch
 */
function runBatch(opts) {
  if (opts.action === "save") {
    const { saved, isGit } = saveSnapshot(opts);
    process.stdout.write(`snapshot (save ${opts.batch}): saved ${saved} path(s)\n`);
    if (!isGit)
      process.stderr.write(
        "snapshot: warning: not a git checkout: only the files of the batch and --extra paths can be restored\n",
      );
    return [];
  }
  if (opts.action === "restore") {
    const { restored, removed, others } = restoreSnapshot(opts);
    process.stdout.write(
      `snapshot (restore ${opts.batch}): restored ${restored.length} path(s), removed ${removed.length}; ${opts.all ? "the working tree is" : "the files of the batch are"} as at save\n`,
    );
    return others;
  }
  const { patchFile, changedFiles, others } = savePatch(opts);
  process.stdout.write(`snapshot (patch ${opts.batch}): ${changedFiles.length} changed file(s) -> ${patchFile}\n`);
  return others;
}

const main = cliMain({
  name: "snapshot",
  usage:
    "Usage: node snapshot.cjs --plan <apply-plan.json> --batch <a001>|all --repo <dir> --action save|restore|patch [--extra <relpath>]... [--all]",
  parse: parseArgs,
  run,
});

module.exports = { main, restoreSnapshot, savePatch, saveSnapshot };

if (require.main === module) process.exit(main());
