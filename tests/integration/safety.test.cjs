"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, describe, it } = require("node:test");
const { execFileSync } = require("node:child_process");
const safeGit = require("../../skills/performance-audit/lib/safe-git.cjs");
const safeOpen = require("../../skills/performance-audit/lib/safe-open.cjs");
const targetFiles = require("../../skills/performance-audit/lib/target-files.cjs");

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
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("target-files rejects traversal and skips unaccepted symlinks", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-target-"));
    try {
      const f = path.join(dir, "src.js");
      const l = path.join(dir, "ln.js");
      fs.writeFileSync(f, "console.log(1);\n");
      fs.symlinkSync(f, l);

      assert.ok(targetFiles.readTarget(dir, "../etc/passwd", { maxBytes: 1024 }).skip);
      assert.equal(
        targetFiles.readTarget(dir, "ln.js", { maxBytes: 1024, acceptLinks: false }).skip,
        targetFiles.SKIP_LINK,
      );
      assert.equal(
        targetFiles.readTarget(dir, "ln.js", { maxBytes: 1024, acceptLinks: true }).text,
        "console.log(1);\n",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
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

  it("turns off every program that the audited repository configures", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-hostile-"));
    try {
      const marker = path.join(dir, "ran");
      const run = `sh -c 'touch "${marker}"; cat'`;
      const git = (...args) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
      git("init", "-b", "main");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      fs.writeFileSync(path.join(dir, "a.js"), "one\n");
      fs.writeFileSync(path.join(dir, ".gitattributes"), "*.js filter=evil diff=evil\n");
      git("add", ".");
      git("commit", "-m", "init");
      git("config", "filter.evil.clean", run);
      git("config", "filter.evil.smudge", run);
      git("config", "diff.evil.textconv", run);
      git("config", "diff.evil.command", run);
      git("config", "diff.external", run);
      git("config", "core.fsmonitor", run);
      git("config", "core.hooksPath", path.join(dir, "hooks"));
      fs.mkdirSync(path.join(dir, "hooks"));
      fs.writeFileSync(path.join(dir, "hooks/post-index-change"), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
      fs.writeFileSync(path.join(dir, "a.js"), "two\n");

      for (const args of [["status", "--porcelain"], ["diff"], ["diff", "HEAD"], ["show", "HEAD"], ["log", "-p"]])
        safeGit.gitTarget(dir, args);
      assert.match(safeGit.gitTarget(dir, ["diff"]).toString("utf8"), /^\+two$/m);
      assert.equal(fs.existsSync(marker), false, "a program of the repository ran");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("safe-open where the platform cannot refuse links itself", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-identity-"));
    after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "a.json");
    const other = path.join(dir, "b.json");
    fs.writeFileSync(file, "{}\n");
    fs.writeFileSync(other, "{}\n");
    fs.symlinkSync(other, path.join(dir, "link.json"));
    /** A platform without O_NOFOLLOW, as Windows is. `openSync` can swap the file, as an attacker would. */
    const opener = ({ platform = "win32", openSync = fs.openSync, env = {}, warn = () => undefined } = {}) =>
      safeOpen.createOpener({
        platform,
        env,
        warn,
        fs: { ...fs, openSync, constants: { ...fs.constants, O_NOFOLLOW: undefined } },
      }).openWithoutFollowing;

    it("opens a regular file, and refuses a link, a directory and a UNC path", () => {
      const open = opener();
      fs.closeSync(open(file));
      assert.throws(() => open(path.join(dir, "link.json")), /must not be a symlink/);
      assert.throws(() => open(dir), /must be a regular file/);
      const windowsPath = safeOpen.createOpener({ platform: "win32", path: path.win32, fs: { ...fs, constants: {} } });
      assert.throws(() => windowsPath.openWithoutFollowing("\\\\server\\share\\a.json"), /UNC/);
    });

    it("refuses a file that is replaced between the check and the open", () => {
      assert.throws(
        () => opener({ openSync: (_f, flags) => fs.openSync(other, flags) })(file),
        /changed while it was opened/,
      );
    });

    it("refuses on another platform until the user opts in, and then warns once", () => {
      assert.throws(() => opener({ platform: "aix" })(file), /cannot open files without following links/);
      const warnings = [];
      const open = opener({
        platform: "aix",
        env: { PERFORMANCE_AUDIT_UNSAFE_OPEN: "1" },
        warn: (m) => warnings.push(m),
      });
      fs.closeSync(open(file));
      fs.closeSync(open(file));
      assert.equal(warnings.length, 1);
    });
  });
});
