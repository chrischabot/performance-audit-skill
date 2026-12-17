#!/usr/bin/env node
"use strict";

/**
 * Per-batch working-tree snapshot, safe restore, and patch saver for Apply mode.
 * Preserves earlier kept batches on the same file and unrelated user edits whenever a later
 * batch is reverted, and removes untracked scratch files created only during the reverted batch.
 *
 * Usage:
 *   node snapshot.cjs --plan <apply-plan.json> --batch <a001> --repo <dir> --action save|restore|patch
 *
 * Node built-ins only.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { gitTarget, rethrowRefused } = require("../safe-git.cjs");

function parseArgs(argv) {
  const opts = { plan: null, batch: null, repo: null, action: null, extra: [], help: false };
  const values = { "--plan": "plan", "--batch": "batch", "--repo": "repo", "--action": "action", "--extra": "extra" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { ...opts, help: true };
    if (!values[arg]) throw new Error(`unknown argument ${arg}`);
    if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
    const v = argv[++i];
    if (arg === "--extra") opts.extra.push(v);
    else opts[values[arg]] = v;
  }
  for (const k of ["plan", "batch", "repo", "action"]) {
    if (!opts[k]) throw new Error(`--${k} is required`);
  }
  if (!["save", "restore", "patch"].includes(opts.action)) throw new Error("--action: save, restore, or patch");
  opts.plan = path.resolve(opts.plan);
  opts.repo = path.resolve(opts.repo);
  return opts;
}

function sha256Buf(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function listGitState(repo) {
  try {
    const out = gitTarget(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { maxBuffer: 64 * 1024 * 1024 }).toString("utf8");
    const tokens = out.split("\0");
    const dirtyTracked = [];
    const untracked = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const entry = tokens[i];
      if (!entry) continue;
      const code = entry.slice(0, 2);
      const rel = entry.slice(3);
      if (code === "??") {
        untracked.push(rel);
      } else {
        dirtyTracked.push(rel);
        // Renames/copies in porcelain -z consume an extra NUL-terminated source path.
        if (code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C") i += 1;
      }
    }
    return { isGit: true, dirtyTracked: [...new Set(dirtyTracked)], untracked: [...new Set(untracked)] };
  } catch (e) {
    rethrowRefused(e);
    return { isGit: false, dirtyTracked: [], untracked: [] };
  }
}

function safeRel(repo, rel) {
  const clean = String(rel || "").replace(/^\.\//, "");
  if (!clean || path.isAbsolute(clean) || clean.split(/[\\/]/).includes("..")) {
    throw new Error(`unsafe relative path "${rel}"`);
  }
  return clean;
}

function backupFile(repo, rel, backupsDir, idx) {
  const full = path.join(repo, rel);
  if (!fs.existsSync(full)) return { existed: false, sha256: null, backup: null };
  const st = fs.lstatSync(full);
  if (!st.isFile()) return { existed: false, sha256: null, backup: null };
  const buf = fs.readFileSync(full);
  const name = `${String(idx).padStart(4, "0")}.bin`;
  fs.writeFileSync(path.join(backupsDir, name), buf);
  return { existed: true, sha256: sha256Buf(buf), backup: name, mode: st.mode };
}

function findBatch(plan, batchId) {
  const b = (plan.batches || []).find((x) => x.batch_id === batchId);
  if (!b) throw new Error(`batch "${batchId}" not found in ${plan.plan_id || "apply-plan.json"}`);
  return b;
}

function snapDirFor(planPath, batchId) {
  return path.join(path.dirname(planPath), "snapshots", batchId);
}

function saveSnapshot(opts) {
  const plan = JSON.parse(fs.readFileSync(opts.plan, "utf8"));
  const batch = findBatch(plan, opts.batch);
  const gitState = listGitState(opts.repo);

  const batchFiles = Array.isArray(batch.files) && batch.files.length ? batch.files : (batch.file ? [batch.file] : []);
  const toSave = [...new Set([...batchFiles, ...gitState.dirtyTracked, ...opts.extra].map((p) => safeRel(opts.repo, p)))];

  const snapDir = snapDirFor(opts.plan, opts.batch);
  const backupsDir = path.join(snapDir, "files");
  fs.rmSync(snapDir, { recursive: true, force: true });
  fs.mkdirSync(backupsDir, { recursive: true });

  const files = {};
  toSave.forEach((rel, idx) => {
    files[rel] = backupFile(opts.repo, rel, backupsDir, idx);
  });

  const manifest = {
    version: 1,
    plan_id: plan.plan_id || null,
    batch_id: opts.batch,
    saved_at: new Date().toISOString(),
    is_git: gitState.isGit,
    files,
    pre_dirty_tracked: gitState.dirtyTracked,
    pre_untracked: gitState.untracked,
  };
  fs.writeFileSync(path.join(snapDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { snapDir, savedFiles: toSave.length, preUntracked: gitState.untracked.length };
}

function restoreSnapshot(opts) {
  const snapDir = snapDirFor(opts.plan, opts.batch);
  const manifestPath = path.join(snapDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) throw new Error(`no saved snapshot for batch "${opts.batch}" at ${manifestPath}`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const backupsDir = path.join(snapDir, "files");

  const restored = [];
  const removed = [];

  // 1. Restore every file saved in pre-batch manifest (preserving earlier kept edits on shared files!).
  for (const [rel, rec] of Object.entries(manifest.files || {})) {
    const clean = safeRel(opts.repo, rel);
    const full = path.join(opts.repo, clean);
    if (rec.existed && rec.backup) {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const data = fs.readFileSync(path.join(backupsDir, rec.backup));
      fs.writeFileSync(full, data);
      if (rec.mode) { try { fs.chmodSync(full, rec.mode); } catch (_) { /* ignore */ } }
      restored.push(clean);
    } else if (!rec.existed && fs.existsSync(full)) {
      fs.unlinkSync(full);
      removed.push(clean);
    }
  }

  // 2. If git repo, restore any OTHER tracked file that became dirty during this batch, and remove newly added untracked files.
  const gitState = listGitState(opts.repo);
  if (gitState.isGit) {
    const savedSet = new Set(Object.keys(manifest.files || {}));
    const preUntracked = new Set(manifest.pre_untracked || []);
    const newlyDirtyTracked = gitState.dirtyTracked.filter((f) => !savedSet.has(f));
    if (newlyDirtyTracked.length) {
      gitTarget(opts.repo, ["checkout", "HEAD", "--", ...newlyDirtyTracked]);
      restored.push(...newlyDirtyTracked);
    }
    for (const u of gitState.untracked) {
      if (preUntracked.has(u) || savedSet.has(u)) continue;
      const clean = safeRel(opts.repo, u);
      const full = path.join(opts.repo, clean);
      if (fs.existsSync(full) && fs.lstatSync(full).isFile()) {
        fs.unlinkSync(full);
        removed.push(clean);
      }
    }
  }
  return { restored: [...new Set(restored)], removed: [...new Set(removed)] };
}

function savePatch(opts) {
  const snapDir = snapDirFor(opts.plan, opts.batch);
  const manifestPath = path.join(snapDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) throw new Error(`no saved snapshot for batch "${opts.batch}"; run --action save before editing`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const backupsDir = path.join(snapDir, "files");
  const gitState = listGitState(opts.repo);

  const preUntracked = new Set(manifest.pre_untracked || []);
  const candidateFiles = new Set([
    ...Object.keys(manifest.files || {}),
    ...gitState.dirtyTracked,
    ...gitState.untracked.filter((u) => !preUntracked.has(u)),
  ]);

  const changedFiles = [];
  const patchParts = [];
  const postHashes = {};

  for (const rel of [...candidateFiles].sort()) {
    const clean = safeRel(opts.repo, rel);
    const full = path.join(opts.repo, clean);
    const existsNow = fs.existsSync(full) && fs.lstatSync(full).isFile();
    const afterBuf = existsNow ? fs.readFileSync(full) : null;
    const afterSha = afterBuf ? sha256Buf(afterBuf) : null;

    const pre = manifest.files && manifest.files[clean];
    let beforeBuf = null;
    let beforeSha = null;
    if (pre) {
      if (pre.existed && pre.backup) {
        beforeBuf = fs.readFileSync(path.join(backupsDir, pre.backup));
        beforeSha = pre.sha256;
      }
    } else if (gitState.isGit && gitState.dirtyTracked.includes(clean)) {
      try {
        beforeBuf = gitTarget(opts.repo, ["show", `HEAD:${clean}`], { maxBuffer: 16 * 1024 * 1024 });
        beforeSha = sha256Buf(beforeBuf);
      } catch (_) { beforeBuf = null; }
    }

    if (beforeSha === afterSha) continue;
    changedFiles.push(clean);
    if (afterSha) postHashes[clean] = afterSha;
    patchParts.push(`--- a/${clean} (${beforeSha ? beforeSha.slice(0, 12) : "missing"})\n+++ b/${clean} (${afterSha ? afterSha.slice(0, 12) : "deleted"})\n`);
  }

  const patchesDir = path.join(path.dirname(opts.plan), "patches");
  fs.mkdirSync(patchesDir, { recursive: true });
  const patchFile = path.join(patchesDir, `${opts.batch}.summary.txt`);
  fs.writeFileSync(patchFile, patchParts.join("\n"), "utf8");
  fs.writeFileSync(path.join(snapDir, "post-batch.json"), `${JSON.stringify({ batch_id: opts.batch, saved_at: new Date().toISOString(), changed_files: changedFiles, post_hashes: postHashes }, null, 2)}\n`, "utf8");
  return { patchFile, changedFiles, postHashes };
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { process.stderr.write(`snapshot: ${e.message}\n`); return 2; }
  if (opts.help) {
    process.stdout.write("Usage: node snapshot.cjs --plan <apply-plan.json> --batch <a001> --repo <dir> --action save|restore|patch [--extra <relpath>]...\n");
    return 0;
  }
  try {
    if (opts.action === "save") {
      const r = saveSnapshot(opts);
      process.stdout.write(`snapshot (save ${opts.batch}): saved ${r.savedFiles} file(s), ${r.preUntracked} pre-existing untracked file(s)\n`);
    } else if (opts.action === "restore") {
      const r = restoreSnapshot(opts);
      process.stdout.write(`snapshot (restore ${opts.batch}): restored ${r.restored.length} file(s), removed ${r.removed.length} file(s)\n`);
    } else {
      const r = savePatch(opts);
      process.stdout.write(`snapshot (patch ${opts.batch}): recorded ${r.changedFiles.length} changed file(s) -> ${r.patchFile}\n`);
    }
    return 0;
  } catch (e) {
    process.stderr.write(`snapshot: ${e.message}\n`);
    return 2;
  }
}

module.exports = { main, parseArgs, restoreSnapshot, savePatch, saveSnapshot };

if (require.main === module) process.exit(main());
