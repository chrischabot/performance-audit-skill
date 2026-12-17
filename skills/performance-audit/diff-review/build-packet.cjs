#!/usr/bin/env node
"use strict";

/**
 * Builds the review packet for performance diff review mode: one self-contained prompt holding
 * the reviewer instructions, universal & companion performance classes, framework defaults,
 * performance profile, known baseline findings, and the change diff.
 *
 * Node built-ins only. Executes zero repository code.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const classes = require("../perf-classes.cjs");
const frameworks = require("../framework-defaults.cjs");
const orgContext = require("../org-context.cjs");
const targetFiles = require("../target-files.cjs");
const gate = require("./gate.cjs");
const { GitRefused, gitTarget } = require("../safe-git.cjs");

const PACKET_VERSION = 1;
const EXIT_NOTHING_TO_REVIEW = 10;
const DATA_MARKER = gate.CHANGE_MARKER;
const PROFILE_PATHS = [
  "PERFORMANCE-PROFILE.md", "PERFORMANCE_PROFILE.md", "performance-profile.md",
  "PERF-PROFILE.md", "perf-profile.md",
  "docs/PERFORMANCE-PROFILE.md", "docs/performance-profile.md", "docs/performance/profile.md",
  ".performance-audit/profile.md", ".github/PERFORMANCE-PROFILE.md", ".gitlab/PERFORMANCE-PROFILE.md",
];
const PROFILE_NAME = /^(?:performance|perf)[-_ ]?profile\.(md|markdown|txt)$/i;
const PROFILE_SKIP = /(^|\/)(node_modules|vendor|third_party|test|tests|__tests__|fixtures)\//;
const BUDGET_MAX = 40;
const HOST_INSTRUCTIONS = path.join(__dirname, "instructions.host.md");
const LIMITS = Object.freeze({
  gitOutputBytes: 256 * 1024 * 1024,
  profileBytes: 60000,
  profileFileBytes: 16 * 1024 * 1024,
  knownFindings: 30,
  listedFiles: 200,
  untrackedFiles: 500,
  untrackedFileBytes: 1024 * 1024,
  selectionFiles: 200,
  selectionFileBytes: 160000,
});

const SKIP_RULES = [
  ["lockfile", /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|go\.sum|composer\.lock|Gemfile\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|pdm\.lock|flake\.lock|mix\.lock|packages\.lock\.json|gradle\.lockfile|pubspec\.lock|Podfile\.lock)$/],
  ["vendored", /(^|\/)(vendor|vendors|node_modules|third_party|third-party|thirdparty|bower_components)\/|^external\//],
  ["generated", /(\.min\.(js|css)|\.map|\.pb\.go|_pb2(_grpc)?\.py|\.pb\.(cc|h)|\.generated\.[a-z]+|\.g\.dart|\.snap)$|(^|\/)(__snapshots__|__generated__|generated|dist|\.yarn)\//],
  ["binary", /\.(png|jpe?g|gif|webp|ico|bmp|tiff?|pdf|woff2?|ttf|otf|eot|mp[34]|mov|avi|wav|ogg|zip|gz|tgz|bz2|xz|7z|jar|war|class|so|dylib|dll|exe|bin|wasm|pyc|o|a|keystore|jks)$/i],
  ["translation", /\.(po|pot|xlf|xliff|resx)$/i],
];
const TEST_DIR = /(^|\/)(tests?|__tests__|testing|testdata|test-data|fixtures|e2e|integration-tests?|test-fixtures|testsuite|src\/test)(\/|$)/i;
const SPEC_DIR = /(^|\/)specs?\//i;
const SPEC_DATA = /\.(ya?ml|json|proto|graphql|wsdl|xsd)$/i;
const TEST_FILE = new RegExp(
  "(_test\\.(go|py|rb|rs|exs?|c|cc|cpp|dart)|_spec\\.rb|\\.(test|spec)\\.[cm]?[jt]sx?|(^|/)test_[^/]+\\.py|(^|/)conftest\\.py" +
  "|Tests?\\.(java|kt|kts|scala|groovy|php|cs|swift)|Spec\\.(kt|scala|groovy|php)|Suite\\.(java|kt|scala)|[a-z0-9]IT\\.(java|kt))$");
const DOC_DIR = /^(docs?|documentation)\/|(^|\/)(changelog\.d|\.changeset|\.changes|releasenotes|src\/changes)\//i;
const DOC_FILE = new RegExp(
  "(^|/)(CHANGELOG|CHANGES|HISTORY|NEWS|RELEASE[-_ ]?NOTES|UPGRADING|AUTHORS|CONTRIBUTORS|LICEN[SC]E|NOTICE|COPYING)([-_.][^/]*)?$" +
  "|(^|/)([Cc]hange[Ll]og|[Cc]hanges|[Hh]istory|[Nn]ews|[Aa]uthors|[Cc]ontributors|[Ll]icen[sc]e|[Nn]otice|[Cc]opying)$" +
  "|\\.(md|mdx|markdown|rst|adoc|txt)$");
// Build, bundler, runtime, schema, and pipeline files that materially affect performance or footprint.
const ALWAYS_REVIEW = /(^|\/)(Cargo\.toml$|package\.json$|tsconfig(\.[^/]+)?\.json$|wrangler(\.[^/]+)?\.(toml|jsonc?)$|(next|vite|webpack|rollup|esbuild)\.config\.[cm]?[jt]s$|schema\.prisma$|CMakeLists\.txt$|Dockerfile(\.[^/]+)?$|Containerfile(\.[^/]+)?$|nginx\.conf$|envoy[^/]*\.(ya?ml|json)$)/i;

class UsageError extends Error {}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function parseArgs(argv) {
  const opts = {
    repo: process.cwd(), base: null, head: "HEAD", mergeBase: true, profile: null, out: null, meta: null,
    maxDiffBytes: 160000, context: 8, budget: null, lineNumbers: true, instructions: null,
    baseline: null, orgContext: null, writeHostInstructions: false, acceptSymlinks: false, skipSymlinks: false, help: false,
  };
  const takesValue = {
    "--repo": "repo", "--base": "base", "--head": "head", "--profile": "profile", "--out": "out",
    "--meta": "meta", "--max-diff-bytes": "maxDiffBytes", "--context": "context", "--budget": "budget",
    "--instructions": "instructions", "--baseline": "baseline", "--org-context": "orgContext",
  };
  const flags = {
    "--no-merge-base": ["mergeBase", false], "--no-line-numbers": ["lineNumbers", false],
    "--write-host-instructions": ["writeHostInstructions", true], "--accept-symlinks": ["acceptSymlinks", true], "--skip-symlinks": ["skipSymlinks", true],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (hasOwn(takesValue, arg)) {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw new UsageError(`${arg} needs a value`);
      opts[takesValue[arg]] = argv[++i];
    } else if (hasOwn(flags, arg)) {
      opts[flags[arg][0]] = flags[arg][1];
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  for (const [flag, key] of [["--max-diff-bytes", "maxDiffBytes"], ["--context", "context"], ["--budget", "budget"]]) {
    if (opts[key] === null || typeof opts[key] === "number") continue;
    if (!/^\d{1,9}$/.test(opts[key])) throw new UsageError(`${flag} needs a non-negative integer`);
    opts[key] = Number(opts[key]);
  }
  try { targetFiles.checkLinkChoice(opts); } catch (e) { throw new UsageError(e.message); }
  return opts;
}

const OUTPUT_CONFIG = [["core.quotepath", "off"], ["color.ui", "false"], ["color.diff", "false"], ["diff.mnemonicPrefix", "false"], ["diff.noprefix", "false"],
  ["diff.relative", "false"], ["diff.srcPrefix", "a/"], ["diff.dstPrefix", "b/"]];
const PARTIAL_CLONE = /lazy fetching disabled|from promisor remote/;

function makeGit(repo) {
  return function git(args, { allowFail = false, raw = false } = {}) {
    try {
      const out = gitTarget(repo, args, {
        maxBuffer: LIMITS.gitOutputBytes, stdio: ["ignore", "pipe", "pipe"], env: { LC_ALL: "C" }, config: OUTPUT_CONFIG,
      });
      return raw ? out : out.toString("utf8");
    } catch (error) {
      if (error instanceof GitRefused) throw new UsageError(error.message);
      const stderr = error.stderr ? error.stderr.toString("utf8") : "";
      if (PARTIAL_CLONE.test(stderr)) throw new UsageError("the clone is partial (missing objects); audit a full clone");
      if (allowFail) return null;
      const detail = stderr ? stderr.trim().split("\n")[0] : error.message;
      throw new UsageError(`git ${args.slice(0, 3).join(" ")} failed: ${detail}`);
    }
  };
}

function resolveBase(git, opts) {
  const env = process.env;
  const candidates = [];
  if (opts.base) candidates.push(opts.base);
  else {
    if (env.CI_MERGE_REQUEST_DIFF_BASE_SHA) candidates.push(env.CI_MERGE_REQUEST_DIFF_BASE_SHA);
    if (env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME) candidates.push(`origin/${env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME}`);
    if (env.GITHUB_BASE_REF) candidates.push(`origin/${env.GITHUB_BASE_REF}`);
    if (env.BITBUCKET_PR_DESTINATION_BRANCH) candidates.push(`origin/${env.BITBUCKET_PR_DESTINATION_BRANCH}`);
    candidates.push("origin/HEAD", "origin/main", "origin/master", "main", "master");
  }
  for (const ref of candidates) {
    const sha = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { allowFail: true });
    if (sha) return { ref, sha: sha.trim() };
  }
  throw new UsageError(`cannot resolve the base ref (tried: ${candidates.join(", ")}). Pass --base <ref>.`);
}

const UNSAFE_CHARS = /[\u0000-\u0008\u000A-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g;
function visible(text) {
  return String(text || "").replace(UNSAFE_CHARS, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function classify({ path: p, binary }) {
  if (binary) return { role: "skip", reason: "binary" };
  for (const [reason, re] of SKIP_RULES) if (re.test(p)) return { role: "skip", reason };
  if (ALWAYS_REVIEW.test(p)) return { role: "review" };
  if (TEST_DIR.test(p) || TEST_FILE.test(p)) return { role: "low", reason: "test" };
  if (SPEC_DIR.test(p) && !SPEC_DATA.test(p)) return { role: "low", reason: "test" };
  if (DOC_DIR.test(p) || DOC_FILE.test(p)) return { role: "low", reason: "documentation" };
  return { role: "review" };
}

function findProfilePath(tracked) {
  const set = new Set(tracked);
  for (const p of PROFILE_PATHS) if (set.has(p)) return p;
  const matches = tracked.filter((p) => !PROFILE_SKIP.test(p) && PROFILE_NAME.test(path.basename(p)));
  matches.sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1));
  return matches[0] || null;
}

function globToRegex(glob) {
  const clean = glob.trim().replace(/^`+|`+$/g, "").replace(/^\.\//, "");
  if (!clean) return null;
  let re = "^";
  for (let i = 0; i < clean.length; i += 1) {
    if (clean[i] === "*" && clean[i + 1] === "*") {
      if (clean[i + 2] === "/") { re += "(?:.*/)?"; i += 2; }
      else { re += ".*"; i += 1; }
    } else if (clean[i] === "*") re += "[^/]*";
    else if (clean[i] === "?") re += "[^/]";
    else re += clean[i].replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${re}$`);
}

function parseProfile(text) {
  const sections = [];
  let cur = null;
  for (const line of String(text || "").split("\n")) {
    const h = /^###\s+(HP\d+\b.*)$/.exec(line.trim());
    if (h) { cur = { name: h[1].trim(), paths: [], rawPaths: [] }; sections.push(cur); continue; }
    if (line.startsWith("## ")) { cur = null; continue; }
    if (cur && /^\s*-\s*paths:\s*(.+)$/i.test(line)) {
      const vals = line.replace(/^\s*-\s*paths:\s*/i, "").split(",").map((s) => s.trim().replace(/^`+|`+$/g, "")).filter(Boolean);
      for (const v of vals) {
        const rx = globToRegex(v);
        if (rx) { cur.paths.push(rx); cur.rawPaths.push(v); }
      }
    }
  }
  return { hotPaths: sections };
}

function focusProfile(text, filePaths) {
  const parsed = parseProfile(text);
  const matched = [];
  for (const hp of parsed.hotPaths) {
    if (filePaths.some((p) => hp.paths.some((rx) => rx.test(p)))) matched.push(hp.name);
  }
  return { matched, parsed };
}

function parseDiff(text) {
  const files = [];
  let file = null;
  let hunk = null;
  for (const line of String(text || "").split("\n")) {
    if (line.startsWith("diff --git ")) {
      if (file) files.push(file);
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      file = { oldPath: m ? m[1] : "", path: m ? m[2] : "", binary: false, deleted: false, hunks: [], lines: [line] };
      hunk = null;
      continue;
    }
    if (!file) continue;
    file.lines.push(line);
    if (line.startsWith("+++ /dev/null")) file.deleted = true;
    else if (line.startsWith("+++ b/")) file.path = line.slice(6).replace(/\t$/, "");
    else if (line.startsWith("Binary files ") || line === "GIT binary patch") file.binary = true;
    else if (line.startsWith("@@ ")) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (m) {
        hunk = { start: Number(m[3]), count: m[4] === undefined ? 1 : Number(m[4]), lines: [line] };
        file.hunks.push(hunk);
      }
    } else if (hunk) {
      hunk.lines.push(line);
    }
  }
  if (file) files.push(file);
  return files;
}

function formatDiffFile(file, lineNumbers) {
  if (!lineNumbers) return file.lines.join("\n");
  const out = [];
  let headLine = 0;
  for (const l of file.lines) {
    if (l.startsWith("@@ ")) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l);
      headLine = m ? Number(m[1]) : 0;
      out.push(l);
    } else if (headLine > 0 && (l.startsWith("+") && !l.startsWith("+++"))) {
      out.push(`${String(headLine).padStart(5)} ${l}`);
      headLine += 1;
    } else if (headLine > 0 && l.startsWith(" ")) {
      out.push(`${String(headLine).padStart(5)} ${l}`);
      headLine += 1;
    } else {
      out.push(l);
    }
  }
  return out.join("\n");
}

function hostInstructions(dir = path.join(__dirname, "..")) {
  const raw = fs.readFileSync(path.join(__dirname, "instructions.md"), "utf8");
  const rendered = classes.withParts(raw, { MARKER: DATA_MARKER, BUDGET: BUDGET_MAX }, dir);
  const rules = classes.candidateRules(dir);
  const ordinary = classes.reviewerSection(dir);
  return `${rendered.trim()}\n\n${rules}\n\n${ordinary}\n`;
}

function build(opts) {
  const skillDir = path.join(__dirname, "..");
  if (opts.writeHostInstructions) {
    const content = hostInstructions(skillDir);
    fs.writeFileSync(HOST_INSTRUCTIONS, content, "utf8");
    return { exit: 0, hostWritten: HOST_INSTRUCTIONS };
  }
  const repo = path.resolve(opts.repo);
  const git = makeGit(repo);
  const base = resolveBase(git, opts);
  const isWorktree = opts.head === "WORKTREE";
  const headSha = isWorktree ? "WORKTREE" : (git(["rev-parse", "--verify", "--quiet", `${opts.head}^{commit}`]) || "").trim();
  const diffBase = opts.mergeBase && !isWorktree
    ? (git(["merge-base", base.sha, headSha], { allowFail: true }) || base.sha).trim()
    : base.sha;
  const diffArgs = isWorktree
    ? ["diff", `-U${opts.context}`, diffBase]
    : ["diff", `-U${opts.context}`, diffBase, headSha];
  const rawDiff = git(diffArgs);
  const parsed = parseDiff(rawDiff);

  // Include untracked files when reviewing WORKTREE.
  if (isWorktree) {
    const untracked = (git(["ls-files", "--others", "--exclude-standard", "-z"], { allowFail: true }) || "").split("\0").filter(Boolean).slice(0, LIMITS.untrackedFiles);
    for (const rel of untracked) {
      const read = targetFiles.readTarget(repo, rel, { maxBytes: LIMITS.untrackedFileBytes, acceptLinks: opts.acceptSymlinks });
      if (read.text === undefined) continue;
      const lines = read.text.split("\n");
      if (lines[lines.length - 1] === "") lines.pop();
      parsed.push({
        oldPath: "/dev/null",
        path: rel,
        binary: read.text.includes("\0"),
        deleted: false,
        hunks: [{ start: 1, count: lines.length, lines: [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)] }],
        lines: [`diff --git a/${rel} b/${rel}`, "new file mode 100644", "--- /dev/null", `+++ b/${rel}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)],
      });
    }
  }

  const reviewed = [];
  const skipped = [];
  for (const f of parsed) {
    const c = classify(f);
    if (c.role === "review" && !f.deleted) reviewed.push(f);
    else skipped.push({ path: f.path, reason: f.deleted ? "deleted" : c.reason });
  }
  if (!reviewed.length) return { exit: EXIT_NOTHING_TO_REVIEW, meta: { reviewed_files: [], skipped } };

  // Read changed files at head for companion/framework/org-context selection.
  const selFiles = [];
  for (const f of reviewed.slice(0, LIMITS.selectionFiles)) {
    let text = null;
    if (isWorktree) {
      const read = targetFiles.readTarget(repo, f.path, { maxBytes: LIMITS.selectionFileBytes, acceptLinks: opts.acceptSymlinks });
      if (read.text !== undefined) text = read.text;
    } else {
      const blob = git(["show", `${headSha}:${f.path}`], { allowFail: true });
      if (blob !== null && Buffer.byteLength(blob) <= LIMITS.selectionFileBytes) text = blob;
    }
    if (text !== null) selFiles.push({ path: f.path, text });
  }

  // Load performance profile from base (so PR cannot silently weaken its own profile).
  const tracked = (git(["ls-files", "-z"], { allowFail: true }) || "").split("\0").filter(Boolean);
  const profilePath = opts.profile || findProfilePath(tracked);
  let profileText = null;
  if (profilePath) {
    if (isWorktree) {
      const r = targetFiles.readTarget(repo, profilePath, { maxBytes: LIMITS.profileFileBytes, acceptLinks: opts.acceptSymlinks });
      if (r.text !== undefined) profileText = r.text.slice(0, LIMITS.profileBytes);
    } else {
      const b = git(["show", `${diffBase}:${profilePath}`], { allowFail: true });
      if (b !== null) profileText = b.slice(0, LIMITS.profileBytes);
    }
  }

  // Known baseline findings touching changed files.
  const knownEntries = [];
  if (opts.baseline) {
    const baseData = JSON.parse(fs.readFileSync(opts.baseline, "utf8"));
    const changedSet = new Set(reviewed.map((f) => f.path));
    for (const f of Array.isArray(baseData.findings) ? baseData.findings : []) {
      if (changedSet.has(f.file)) knownEntries.push(f);
    }
  }
  const knownSlice = knownEntries.slice(0, LIMITS.knownFindings);

  // Build diff body respecting maxDiffBytes.
  const includedDiffs = [];
  const omittedFiles = [];
  let diffBytes = 0;
  for (const f of reviewed) {
    const formatted = formatDiffFile(f, opts.lineNumbers);
    const bytes = Buffer.byteLength(formatted) + 12;
    if (diffBytes + bytes > opts.maxDiffBytes && includedDiffs.length > 0) {
      omittedFiles.push(f.path);
      continue;
    }
    diffBytes += bytes;
    includedDiffs.push({ file: f, text: formatted });
  }

  const changedLines = reviewed.reduce((n, f) => n + f.hunks.reduce((m, h) => m + h.count, 0), 0);
  const budget = opts.budget !== null ? opts.budget : Math.min(BUDGET_MAX, 8 + reviewed.length * 2 + Math.floor(changedLines / 150));

  const instrRaw = fs.readFileSync(opts.instructions || path.join(__dirname, "instructions.md"), "utf8");
  const instr = classes.withParts(instrRaw, { MARKER: DATA_MARKER, BUDGET: budget }, skillDir);
  const comp = classes.companionSection(selFiles, skillDir, "change");
  const fw = frameworks.frameworkSection(selFiles, skillDir, "change");
  const org = orgContext.readContext(repo, opts.orgContext, { acceptLinks: opts.acceptSymlinks });
  const orgSec = orgContext.contextSection(selFiles, org, "change");

  const sections = [
    instr.trim(),
    classes.candidateRules(skillDir),
    classes.reviewerSection(skillDir),
    ...(comp.text ? [comp.text] : []),
    ...(fw.text ? [fw.text] : []),
    ...(orgSec.text ? [orgSec.text] : []),
    DATA_MARKER,
    "## Performance profile",
    profileText ? `From \`${profilePath}\`:\n\n${profileText.trim()}` : "No `PERFORMANCE-PROFILE.md` found in this repository.",
  ];
  if (knownSlice.length) {
    sections.push("## Known findings", "", ...knownSlice.map((k) => `- \`${k.id}\` (${k.severity}, [${k.catalogue_id}]) \`${k.file}:${k.line}\` — ${k.title}`));
  }
  sections.push(
    "## Change summary",
    `- Base: \`${diffBase}\` (${base.ref})`,
    `- Head: \`${headSha}\``,
    `- Reviewed files (${includedDiffs.length}/${reviewed.length}): ${includedDiffs.map((x) => `\`${visible(x.file.path)}\``).join(", ")}`,
  );
  if (omittedFiles.length) sections.push(`- Omitted (over --max-diff-bytes): ${omittedFiles.map((p) => `\`${visible(p)}\``).join(", ")}`);
  if (skipped.length) sections.push(`- Skipped (${skipped.length}): ${skipped.slice(0, 20).map((s) => `\`${visible(s.path)}\` (${s.reason})`).join(", ")}`);
  sections.push("## Diff", "", "```diff", ...includedDiffs.map((x) => x.text), "```", gate.PACKET_DATA_END);

  const packet = `${sections.join("\n\n")}\n`;
  const meta = {
    version: PACKET_VERSION,
    base: diffBase,
    head: headSha,
    profile: profilePath ? { path: profilePath, sha256: profileText ? crypto.createHash("sha256").update(profileText).digest("hex") : null, matched: profileText ? focusProfile(profileText, reviewed.map((f) => f.path)).matched : [] } : null,
    companions: comp.chosen,
    frameworks: fw.chosen,
    org_context: orgSec.chosen,
    known_ids: knownSlice.map((k) => k.id),
    reviewed_files: includedDiffs.map((x) => ({
      path: x.file.path,
      ranges: x.file.hunks.map((h) => [h.start, h.start + Math.max(h.count - 1, 0)]),
    })),
    coverage: { omitted_files: omittedFiles, skipped_count: skipped.length },
  };

  if (opts.out) {
    fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
    fs.writeFileSync(opts.out, packet, "utf8");
  }
  if (opts.meta) {
    fs.mkdirSync(path.dirname(path.resolve(opts.meta)), { recursive: true });
    fs.writeFileSync(opts.meta, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  }
  return { exit: 0, packet, meta };
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { process.stderr.write(`build-packet: ${e.message}\n`); return 2; }
  if (opts.help) {
    process.stdout.write("Usage: node build-packet.cjs [--repo <dir>] [--base <ref>] [--head <ref|WORKTREE>] [--profile <path>] [--baseline <file>] [--org-context <file>] [--out <file>] [--meta <file>] [--write-host-instructions]\n");
    return 0;
  }
  try {
    const res = build(opts);
    if (res.hostWritten) { process.stdout.write(`Wrote ${res.hostWritten}\n`); return 0; }
    if (res.exit === EXIT_NOTHING_TO_REVIEW) { process.stderr.write("build-packet: nothing to review\n"); return EXIT_NOTHING_TO_REVIEW; }
    if (opts.out) process.stdout.write(`build-packet: ${res.meta.reviewed_files.length} files, profile ${res.meta.profile ? res.meta.profile.path : "none"}, known ${res.meta.known_ids.length}\n`);
    else process.stdout.write(res.packet);
    return 0;
  } catch (e) {
    process.stderr.write(`build-packet: ${e.message}\n`);
    return 2;
  }
}

if (require.main === module) process.exit(main());

module.exports = {
  ALWAYS_REVIEW,
  BUDGET_MAX,
  DATA_MARKER,
  EXIT_NOTHING_TO_REVIEW,
  HOST_INSTRUCTIONS,
  PROFILE_PATHS,
  UsageError,
  build,
  classify,
  findProfilePath,
  focusProfile,
  hostInstructions,
  main,
  parseArgs,
  parseDiff,
  parseProfile,
  visible,
};
