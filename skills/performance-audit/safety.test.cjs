"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const safeOpen = require("./safe-open.cjs");
const safeGit = require("./safe-git.cjs");
const targetFiles = require("./target-files.cjs");

describe("safe-open, safe-git, and target-files", () => {
  it("safe-open reads regular files and refuses symlinks without opt-in", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-safe-open-"));
    try {
      const real = path.join(dir, "a.json");
      const link = path.join(dir, "link.json");
      fs.writeFileSync(real, "{}\n");
      fs.symlinkSync(real, link);

      const fd = safeOpen.openWithoutFollowing(real, { label: "a.json" });
      fs.closeSync(fd);

      assert.throws(() => safeOpen.openWithoutFollowing(link, { label: "link.json" }), safeOpen.SafeOpenError);
      const fd2 = safeOpen.openWithoutFollowing(link, { label: "link.json", unsafeOpen: true });
      fs.closeSync(fd2);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("target-files rejects traversal and skips unaccepted symlinks", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-target-"));
    try {
      const f = path.join(dir, "src.js");
      const l = path.join(dir, "ln.js");
      fs.writeFileSync(f, "console.log(1);\n");
      fs.symlinkSync(f, l);

      assert.ok(targetFiles.readTarget(dir, "../etc/passwd", { maxBytes: 1024 }).skip);
      assert.equal(targetFiles.readTarget(dir, "ln.js", { maxBytes: 1024, acceptLinks: false }).skip, targetFiles.SKIP_LINK);
      assert.equal(targetFiles.readTarget(dir, "ln.js", { maxBytes: 1024, acceptLinks: true }).text, "console.log(1);\n");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("safe-git runs git safely and refuses core.worktree pointing outside repo", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-safegit-"));
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "perf-safegit-other-"));
    try {
      execFileSync("git", ["-C", dir, "init", "-b", "main"], { stdio: "ignore" });
      execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"]);
      execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
      fs.writeFileSync(path.join(dir, "a.js"), "export const x = 1;\n");
      execFileSync("git", ["-C", dir, "add", "."]);
      execFileSync("git", ["-C", dir, "commit", "-m", "init"], { stdio: "ignore" });

      const out = safeGit.gitTarget(dir, ["ls-files"]).toString("utf8").trim();
      assert.equal(out, "a.js");

      const bad = fs.mkdtempSync(path.join(os.tmpdir(), "perf-safegit-bad-"));
      execFileSync("git", ["-C", bad, "init", "-b", "main"], { stdio: "ignore" });
      execFileSync("git", ["-C", bad, "config", "core.worktree", other]);
      assert.throws(() => safeGit.gitTarget(bad, ["ls-files"]), safeGit.GitRefused);
      fs.rmSync(bad, { recursive: true, force: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});
