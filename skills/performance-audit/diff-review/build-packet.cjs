#!/usr/bin/env node
"use strict";

/**
 * Builds the review packet for performance diff review mode: one self-contained prompt holding
 * the reviewer instructions, universal & companion performance classes, framework defaults,
 * performance profile, known baseline findings, and the change diff.
 *
 * Node built-ins only. Executes zero repository code.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const diffParser = require("./parse-diff.cjs");
const frameworks = require("../framework-defaults.cjs");
const { cliMain, readArgs } = require("../lib/cli.cjs");
const { messageOf } = require("../lib/errors.cjs");
const { isDismissed } = require("../lib/finding-match.cjs");
const pathRoles = require("../lib/path-roles.cjs");
const profileFile = require("../lib/profile-file.cjs");
const promptTemplates = require("../lib/prompt-templates.cjs");
const { GitRefused, gitTarget } = require("../lib/safe-git.cjs");
const sanitize = require("../lib/sanitize.cjs");
const targetFiles = require("../lib/target-files.cjs");
const vocab = require("../lib/vocabulary.cjs");
const orgContext = require("../org-context.cjs");
const classes = require("../perf-classes.cjs");

const { visible } = targetFiles;

/** @typedef {import("./parse-diff.cjs").DiffFile} DiffFile */
/** @typedef {import("./parse-diff.cjs").Hunk} Hunk */
/** @typedef {import("../lib/types").SourceText} SourceText */
/** @typedef {import("../lib/types").IdentifiedFinding} IdentifiedFinding */
/** @typedef {ReturnType<typeof parseArgs>} PacketOptions */
/** @typedef {ReturnType<typeof makeGit>} Git */
/** @typedef {ReturnType<typeof resolveRevisions>} Revisions */
/** @typedef {{ path: string; reason: string }} SkippedFile */

const PACKET_VERSION = 1;

const EXIT_NOTHING_TO_REVIEW = 10;

const BUDGET_MAX = 40;

const SKILL_DIR = path.join(__dirname, "..");

const INSTRUCTIONS = path.join(__dirname, "instructions.md");

const HOST_INSTRUCTIONS = path.join(__dirname, "instructions.host.md");

const LIMITS = Object.freeze({
  gitOutputBytes: 256 * 1024 * 1024,
  profileBytes: 60000,
  profileFileBytes: 16 * 1024 * 1024,
  knownFindings: 30,
  untrackedFiles: 500,
  untrackedFileBytes: 1024 * 1024,
  selectionFiles: 200,
  selectionFileBytes: 160000,
});

const VALUE_OPTIONS = /** @type {const} */ ([
  "--repo",
  "--base",
  "--head",
  "--profile",
  "--out",
  "--meta",
  "--max-diff-bytes",
  "--context",
  "--budget",
  "--instructions",
  "--baseline",
  "--org-context",
]);

/** @param {readonly string[]} argv */
function parseArgs(argv) {
  const args = readArgs(argv, {
    values: VALUE_OPTIONS,
    flags: [
      "--no-merge-base",
      "--no-line-numbers",
      "--write-host-instructions",
      "--accept-symlinks",
      "--skip-symlinks",
    ],
  });
  for (const name of VALUE_OPTIONS) if (args.value(name)?.startsWith("--")) throw new Error(`${name} needs a value`);
  const opts = {
    repo: args.value("--repo") ?? process.cwd(),
    base: args.value("--base"),
    head: args.value("--head") ?? "HEAD",
    mergeBase: !args.flag("--no-merge-base"),
    profile: args.value("--profile"),
    out: args.value("--out"),
    meta: args.value("--meta"),
    maxDiffBytes: args.integer("--max-diff-bytes", 160000, 0),
    context: args.integer("--context", 8, 0),
    budget: args.value("--budget") === null ? null : args.integer("--budget", 0, 0),
    lineNumbers: !args.flag("--no-line-numbers"),
    instructions: args.value("--instructions"),
    baseline: args.value("--baseline"),
    orgContext: args.value("--org-context"),
    writeHostInstructions: args.flag("--write-host-instructions"),
    acceptSymlinks: args.flag("--accept-symlinks"),
    skipSymlinks: args.flag("--skip-symlinks"),
  };
  targetFiles.checkLinkChoice(opts);
  return opts;
}

/** @type {[string, string][]} */
const OUTPUT_CONFIG = [
  ["core.quotepath", "off"],
  ["color.ui", "false"],
  ["color.diff", "false"],
  ["diff.mnemonicPrefix", "false"],
  ["diff.noprefix", "false"],
  ["diff.relative", "false"],
  ["diff.srcPrefix", "a/"],
  ["diff.dstPrefix", "b/"],
];

const PARTIAL_CLONE = /lazy fetching disabled|from promisor remote/;

/** @param {unknown} error */
function stderrOf(error) {
  return error instanceof Error && "stderr" in error && Buffer.isBuffer(error.stderr)
    ? error.stderr.toString("utf8")
    : "";
}

/** @param {string} repo */
function makeGit(repo) {
  /**
   * @param {string[]} args
   * @returns {{ out: string; failure?: undefined } | { out: null; failure: string }}
   */
  const execute = (args) => {
    try {
      const out = gitTarget(repo, args, {
        maxBuffer: LIMITS.gitOutputBytes,
        stdio: ["ignore", "pipe", "pipe"],
        env: { LC_ALL: "C" },
        config: OUTPUT_CONFIG,
      });
      return { out: out.toString("utf8") };
    } catch (error) {
      if (error instanceof GitRefused) throw error;
      const stderr = stderrOf(error);
      if (PARTIAL_CLONE.test(stderr)) throw new Error("the clone is partial (missing objects); audit a full clone");
      const detail = stderr ? stderr.trim().split("\n")[0] : messageOf(error);
      return { out: null, failure: `git ${args.slice(0, 3).join(" ")} failed: ${detail}` };
    }
  };

  return {
    /**
     * The output of a git command, or null when git reports a failure.
     * @param {string[]} args
     */
    attempt: (args) => execute(args).out,
    /** @param {string[]} args */
    run(args) {
      const { out, failure } = execute(args);
      if (out === null) throw new Error(failure);
      return out;
    },
  };
}

/**
 * @param {Git} git
 * @param {string | null} wanted
 */
function resolveBase(git, wanted) {
  const env = process.env;
  /** @type {string[]} */
  const candidates = [];
  if (wanted) candidates.push(wanted);
  else {
    if (env.CI_MERGE_REQUEST_DIFF_BASE_SHA) candidates.push(env.CI_MERGE_REQUEST_DIFF_BASE_SHA);
    if (env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME) candidates.push(`origin/${env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME}`);
    if (env.GITHUB_BASE_REF) candidates.push(`origin/${env.GITHUB_BASE_REF}`);
    if (env.BITBUCKET_PR_DESTINATION_BRANCH) candidates.push(`origin/${env.BITBUCKET_PR_DESTINATION_BRANCH}`);
    candidates.push("origin/HEAD", "origin/main", "origin/master", "main", "master");
  }
  for (const ref of candidates) {
    const sha = git.attempt(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (sha) return { ref, sha: sha.trim() };
  }
  throw new Error(`cannot resolve the base ref (tried: ${candidates.join(", ")}). Pass --base <ref>.`);
}

/**
 * @param {Git} git
 * @param {PacketOptions} opts
 */
function resolveRevisions(git, opts) {
  const base = resolveBase(git, opts.base);
  const isWorktree = opts.head === "WORKTREE";
  const headSha = isWorktree
    ? "WORKTREE"
    : git.run(["rev-parse", "--verify", "--quiet", `${opts.head}^{commit}`]).trim();
  const mergeBase = opts.mergeBase ? git.attempt(["merge-base", base.sha, isWorktree ? "HEAD" : headSha]) : null;
  return { baseRef: base.ref, diffBase: (mergeBase || base.sha).trim(), headSha, isWorktree };
}

/** @param {string} dir */
function hostInstructions(dir) {
  const raw = fs.readFileSync(INSTRUCTIONS, "utf8");
  const rendered = promptTemplates.withParts(raw, { MARKER: vocab.CHANGE_MARKER, BUDGET: BUDGET_MAX }, dir);
  return `${rendered.trim()}\n\n${classes.candidateRules(dir)}\n\n${classes.reviewerSection(dir)}\n`;
}

/** @param {string | null} output */
const nulList = (output) => (output ?? "").split("\0").filter(Boolean);

/**
 * Untracked files as diff entries that add every line.
 * @param {string} repo
 * @param {Git} git
 * @param {boolean} acceptLinks
 */
function untrackedFiles(repo, git, acceptLinks) {
  /** @type {DiffFile[]} */
  const files = [];
  const listed = nulList(git.attempt(["ls-files", "--others", "--exclude-standard", "-z"]));
  for (const rel of listed.slice(0, LIMITS.untrackedFiles)) {
    const read = targetFiles.readTarget(repo, rel, { maxBytes: LIMITS.untrackedFileBytes, acceptLinks });
    if (read.text === undefined) continue;
    const lines = read.text.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    const hunkLines = [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)];
    files.push({
      oldPath: "/dev/null",
      path: rel,
      binary: read.text.includes("\0"),
      deleted: false,
      headerLines: [`diff --git a/${rel} b/${rel}`, "new file mode 100644", "--- /dev/null", `+++ b/${rel}`],
      hunks: [{ oldStart: 0, oldCount: 0, start: 1, count: lines.length, lines: hunkLines }],
    });
  }
  return files;
}

/**
 * @param {string} repo
 * @param {Git} git
 * @param {Revisions} rev
 * @param {PacketOptions} opts
 */
function collectDiff(repo, git, rev, opts) {
  const range = rev.isWorktree ? [rev.diffBase] : [rev.diffBase, rev.headSha];
  const changed = diffParser.parseDiff(git.run(["diff", `-U${opts.context}`, ...range]));
  return rev.isWorktree ? [...changed, ...untrackedFiles(repo, git, opts.acceptSymlinks)] : changed;
}

/** @param {DiffFile[]} changed */
function chooseFiles(changed) {
  /** @type {DiffFile[]} */
  const reviewed = [];
  /** @type {SkippedFile[]} */
  const skipped = [];
  for (const f of changed) {
    const c = pathRoles.classify(f);
    if (c.role === "review") reviewed.push(f);
    else skipped.push({ path: f.path, reason: c.reason });
  }
  return { reviewed, skipped };
}

/**
 * The text of the changed files, at the base revision for a deleted file, for companion, framework and context selection.
 * @param {string} repo
 * @param {Git} git
 * @param {Revisions} rev
 * @param {DiffFile[]} reviewed
 * @param {boolean} acceptLinks
 */
function readSelectionTexts(repo, git, rev, reviewed, acceptLinks) {
  /** @param {string} spec */
  const blobText = (spec) => {
    const blob = git.attempt(["show", spec]);
    return blob !== null && Buffer.byteLength(blob) <= LIMITS.selectionFileBytes ? blob : undefined;
  };
  /** @param {DiffFile} f */
  const textOf = (f) => {
    if (f.deleted) return blobText(`${rev.diffBase}:${f.oldPath || f.path}`);
    if (!rev.isWorktree) return blobText(`${rev.headSha}:${f.path}`);
    return targetFiles.readTarget(repo, f.path, { maxBytes: LIMITS.selectionFileBytes, acceptLinks }).text;
  };
  /** @type {SourceText[]} */
  const texts = [];
  for (const f of reviewed.slice(0, LIMITS.selectionFiles)) {
    const text = textOf(f);
    if (text !== undefined) texts.push({ path: f.path, text });
  }
  return texts;
}

/**
 * Loads the performance profile from the base revision, so that a change cannot weaken its own profile. A file named
 * with --profile that the base does not have is read from disk: the caller chose it, and it can be outside the repository.
 * @param {string} repo
 * @param {Git} git
 * @param {Revisions} rev
 * @param {PacketOptions} opts
 * @returns {{ path: string | null; text: string | null; source: string }}
 */
function loadProfile(repo, git, rev, opts) {
  const atBase = nulList(git.attempt(["ls-tree", "-r", "--name-only", "-z", rev.diffBase]));
  const tracked = atBase.length ? atBase : nulList(git.attempt(["ls-files", "-z"]));
  const profilePath = opts.profile || profileFile.findProfilePath(tracked);
  if (!profilePath) return { path: null, text: null, source: "" };
  let source = "base revision";
  let text = git.attempt(["show", `${rev.diffBase}:${profilePath}`]);
  if (text === null && opts.profile) {
    text = fs.readFileSync(path.resolve(repo, opts.profile), "utf8");
    source = "file on disk";
  } else if (text === null && rev.isWorktree) {
    const read = targetFiles.readTarget(repo, profilePath, {
      maxBytes: LIMITS.profileFileBytes,
      acceptLinks: opts.acceptSymlinks,
    });
    text = read.text ?? null;
    source = "working tree";
  }
  return { path: profilePath, text: text === null ? null : text.slice(0, LIMITS.profileBytes), source };
}

/**
 * Loads the organisation context from `--org-context`, or from the base revision.
 * @param {string} repo
 * @param {Git} git
 * @param {Revisions} rev
 * @param {PacketOptions} opts
 */
function loadContext(repo, git, rev, opts) {
  if (opts.orgContext) return orgContext.readContext(repo, opts.orgContext, { acceptLinks: opts.acceptSymlinks });
  const text = git.attempt(["show", `${rev.diffBase}:${orgContext.REPO_FILE}`]);
  return text === null ? null : orgContext.fromText(orgContext.REPO_FILE, text);
}

/**
 * The baseline findings in the changed files that no check or person dismissed.
 * @param {string | null} baselineFile
 * @param {DiffFile[]} reviewed
 * @returns {IdentifiedFinding[]}
 */
function loadKnownFindings(baselineFile, reviewed) {
  if (!baselineFile) return [];
  const baseline = /** @type {import("../lib/types").Baseline} */ (JSON.parse(fs.readFileSync(baselineFile, "utf8")));
  if (!Array.isArray(baseline.findings)) return [];
  const changed = new Set(reviewed.map((f) => f.path));
  return baseline.findings
    .filter((f) => changed.has(f.file) && f.status !== "rejected" && !isDismissed(f))
    .slice(0, LIMITS.knownFindings);
}

/**
 * The first lines of a hunk that is larger than the whole budget.
 * @param {string} text
 * @param {number} maxBytes
 */
function truncateHunk(text, maxBytes) {
  /** @type {string[]} */
  const kept = [];
  let bytes = 0;
  for (const line of text.split("\n")) {
    const lineBytes = Buffer.byteLength(line) + 1;
    if (kept.length > 0 && bytes + lineBytes > maxBytes) break;
    kept.push(line);
    bytes += lineBytes;
  }
  kept.push("... [hunk truncated to respect --max-diff-bytes]");
  return kept.join("\n");
}

/**
 * Fits single hunks of a file into `room` bytes. A truncated hunk is both fitted and dropped, so its range counts as omitted.
 * @param {DiffFile} file
 * @param {number} room
 * @param {{ lineNumbers: boolean; mustFit: boolean }} options `mustFit` truncates the first hunk when no hunk would fit
 */
function fitHunks(file, room, { lineNumbers, mustFit }) {
  const header = file.headerLines.join("\n");
  const headerBytes = Buffer.byteLength(header) + 12;
  /** @type {{ hunk: Hunk; text: string }[]} */
  const fitted = [];
  /** @type {Hunk[]} */
  const dropped = [];
  let bytes = headerBytes;
  for (const hunk of file.hunks) {
    let text = diffParser.formatHunk(hunk, lineNumbers, file.deleted);
    if (bytes + Buffer.byteLength(text) + 2 > room) {
      dropped.push(hunk);
      if (!mustFit || fitted.length) continue;
      text = truncateHunk(text, Math.max(128, room - headerBytes - 80));
    }
    fitted.push({ hunk, text });
    bytes += Buffer.byteLength(text) + 2;
  }
  return {
    hunks: fitted.map((x) => x.hunk),
    text: [header, ...fitted.map((x) => x.text)].join("\n"),
    bytes,
    dropped,
  };
}

/**
 * Fits the diff into `--max-diff-bytes` by whole files first, then by hunk.
 * @param {DiffFile[]} reviewed
 * @param {{ maxDiffBytes: number; lineNumbers: boolean }} options
 */
function budgetDiff(reviewed, { maxDiffBytes, lineNumbers }) {
  /** @type {{ file: DiffFile; hunks: Hunk[]; text: string }[]} */
  const included = [];
  /** @type {string[]} */
  const omittedFiles = [];
  /** @type {{ path: string; ranges: import("../lib/types").LineRange[] }[]} */
  const omittedRanges = [];
  let used = 0;
  for (const file of reviewed) {
    const text = diffParser.formatDiffFile(file, lineNumbers);
    const bytes = Buffer.byteLength(text) + 12;
    if (used + bytes <= maxDiffBytes) {
      used += bytes;
      included.push({ file, hunks: file.hunks, text });
      continue;
    }
    const part = fitHunks(file, maxDiffBytes - used, { lineNumbers, mustFit: included.length === 0 });
    if (!part.hunks.length) {
      omittedFiles.push(file.path);
      continue;
    }
    used += part.bytes;
    included.push({ file, hunks: part.hunks, text: part.text });
    if (part.dropped.length)
      omittedRanges.push({
        path: file.path,
        ranges: part.dropped.map((h) => diffParser.hunkRange(h, file.deleted)),
      });
  }
  return { included, omittedFiles, omittedRanges };
}

/** @param {DiffFile[]} reviewed */
function defaultBudget(reviewed) {
  const changedLines = reviewed.flatMap((f) => f.hunks).reduce((n, h) => n + Math.max(h.count, h.oldCount), 0);
  return Math.min(BUDGET_MAX, 8 + reviewed.length * 2 + Math.floor(changedLines / 150));
}

/**
 * @typedef {object} PacketParts
 * @property {string} instructions
 * @property {Revisions} rev
 * @property {DiffFile[]} reviewed
 * @property {SkippedFile[]} skipped
 * @property {{ path: string | null; text: string | null; source: string; edited: boolean }} profile
 * @property {boolean} contextEdited
 * @property {IdentifiedFinding[]} known
 * @property {ReturnType<typeof budgetDiff>} diff
 * @property {ReturnType<typeof selectSections>} selected
 */

/**
 * @param {SourceText[]} texts
 * @param {ReturnType<typeof loadContext>} context
 */
function selectSections(texts, context) {
  return {
    companions: classes.companionSection(texts, SKILL_DIR, "change"),
    frameworks: frameworks.frameworkSection(texts, SKILL_DIR, "change"),
    context: orgContext.contextSection(texts, context, "change"),
  };
}

/** @param {PacketParts} parts */
function changeSummary({ rev, reviewed, skipped, diff }) {
  const files = diff.included.map((x) => `\`${visible(x.file.path)}\`${x.file.deleted ? " (deleted)" : ""}`);
  const lines = [
    "## Change summary",
    `- Base: \`${rev.diffBase}\` (${rev.baseRef})`,
    `- Head: \`${rev.headSha}\``,
    `- Reviewed files (${files.length}/${reviewed.length}): ${files.join(", ")}`,
  ];
  if (diff.omittedFiles.length)
    lines.push(
      `- Omitted files (over --max-diff-bytes): ${diff.omittedFiles.map((p) => `\`${visible(p)}\``).join(", ")}`,
    );
  if (diff.omittedRanges.length) {
    const ranges = diff.omittedRanges.map(
      (r) => `\`${visible(r.path)}\` lines ${r.ranges.map(([a, b]) => `${a}-${b}`).join(", ")}`,
    );
    lines.push(`- Omitted hunks (over --max-diff-bytes): ${ranges.join("; ")}`);
  }
  if (skipped.length) {
    const sample = skipped.slice(0, 20).map((s) => `\`${visible(s.path)}\` (${s.reason})`);
    lines.push(`- Skipped (${skipped.length}): ${sample.join(", ")}`);
  }
  return lines;
}

/** @param {PacketParts} parts */
function renderPacket(parts) {
  const { profile, known, selected } = parts;
  const sections = [
    parts.instructions.trim(),
    classes.candidateRules(SKILL_DIR),
    classes.reviewerSection(SKILL_DIR),
    ...(selected.companions.text ? [selected.companions.text] : []),
    ...(selected.frameworks.text ? [selected.frameworks.text] : []),
    vocab.CHANGE_MARKER,
    "## Performance profile",
    profile.text
      ? `From \`${profile.path}\` (${profile.source}):\n\n${sanitize.dataBlock(
          profileFile.focusText(
            profile.text,
            parts.reviewed.map((f) => f.path),
          ),
        )}`
      : "No `PERFORMANCE-PROFILE.md` found in this repository.",
  ];
  if (selected.context.text) sections.push(selected.context.text);
  if (parts.contextEdited || profile.edited) {
    const edited = [...(parts.contextEdited ? [orgContext.REPO_FILE] : []), ...(profile.edited ? [profile.path] : [])];
    sections.push(
      `> Note: this change modifies ${edited.map((p) => `\`${p}\``).join(" and ")}. ${profile.edited && profile.source !== "base revision" ? "The profile above is the edited text, because the base has none" : "Base-revision content is shown above"}; inspect the diff for weakened budgets or suppressed checks.`,
    );
  }
  if (known.length) {
    sections.push(
      "## Known findings",
      "",
      ...known.map((k) => `- \`${k.id}\` (${k.severity}, [${k.catalogue_id}]) \`${k.file}:${k.line}\` — ${k.title}`),
    );
  }
  const body = parts.diff.included.map((x) => x.text).join("\n");
  const fence = sanitize.fenceFor(body);
  sections.push(...changeSummary(parts), "## Diff", "", `${fence}diff`, body, fence, vocab.PACKET_DATA_END);
  return `${sections.join("\n\n")}\n`;
}

/** @param {PacketParts} parts */
function packetMeta({ rev, reviewed, skipped, profile, contextEdited, known, diff, selected }) {
  return {
    version: PACKET_VERSION,
    base: rev.diffBase,
    head: rev.headSha,
    profile: profile.path
      ? {
          path: profile.path,
          sha256: profile.text ? crypto.createHash("sha256").update(profile.text).digest("hex") : null,
          matched: profile.text
            ? profileFile.focusProfile(
                profile.text,
                reviewed.map((f) => f.path),
              ).matched
            : [],
        }
      : null,
    profile_edited: profile.edited,
    context_edited: contextEdited,
    companions: selected.companions.chosen,
    companions_dropped: selected.companions.dropped,
    frameworks: selected.frameworks.chosen,
    org_context: selected.context.chosen,
    known_ids: known.map((k) => k.id),
    reviewed_files: diff.included.map((x) => ({
      path: x.file.path,
      ...(x.file.deleted ? { deleted: true } : {}),
      ranges: x.hunks.map((h) => diffParser.hunkRange(h, x.file.deleted)),
    })),
    coverage: {
      omitted_files: diff.omittedFiles,
      omitted_ranges: diff.omittedRanges,
      skipped_count: skipped.length,
    },
  };
}

/**
 * @param {string} file
 * @param {string} content
 */
function writeOutput(file, content) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

/** @param {PacketOptions} opts */
function build(opts) {
  const repo = path.resolve(opts.repo);
  const git = makeGit(repo);
  const rev = resolveRevisions(git, opts);
  const changed = collectDiff(repo, git, rev, opts);
  const { reviewed, skipped } = chooseFiles(changed);
  if (!reviewed.length) return { exit: EXIT_NOTHING_TO_REVIEW, meta: { reviewed_files: [], skipped } };

  const texts = readSelectionTexts(repo, git, rev, reviewed, opts.acceptSymlinks);
  const changedPaths = new Set(changed.map((f) => f.path));
  const profile = loadProfile(repo, git, rev, opts);
  const context = loadContext(repo, git, rev, opts);
  /** @type {PacketParts} */
  const parts = {
    instructions: promptTemplates.withParts(
      fs.readFileSync(opts.instructions || INSTRUCTIONS, "utf8"),
      { MARKER: vocab.CHANGE_MARKER, BUDGET: opts.budget ?? defaultBudget(reviewed) },
      SKILL_DIR,
    ),
    rev,
    reviewed,
    skipped,
    profile: { ...profile, edited: profile.path !== null && changedPaths.has(profile.path) },
    contextEdited: changedPaths.has(orgContext.REPO_FILE),
    known: loadKnownFindings(opts.baseline, reviewed),
    diff: budgetDiff(reviewed, opts),
    selected: selectSections(texts, context),
  };
  const packet = renderPacket(parts);
  const meta = packetMeta(parts);
  if (opts.out) writeOutput(opts.out, packet);
  if (opts.meta) writeOutput(opts.meta, `${JSON.stringify(meta, null, 2)}\n`);
  return { exit: 0, packet, meta };
}

const main = cliMain({
  name: "build-packet",
  usage:
    "Usage: node build-packet.cjs [--repo <dir>] [--base <ref>] [--head <ref|WORKTREE>] [--profile <path>] [--baseline <file>] [--org-context <file>] [--out <file>] [--meta <file>] [--max-diff-bytes 160000] [--context 8] [--budget <n>] [--no-merge-base] [--no-line-numbers] [--accept-symlinks | --skip-symlinks]\n       node build-packet.cjs --write-host-instructions",
  parse: parseArgs,
  run(opts) {
    if (opts.writeHostInstructions) {
      fs.writeFileSync(HOST_INSTRUCTIONS, hostInstructions(SKILL_DIR), "utf8");
      process.stdout.write(`Wrote ${HOST_INSTRUCTIONS}\n`);
      return 0;
    }
    const res = build(opts);
    if (res.packet === undefined) {
      process.stderr.write("build-packet: nothing to review\n");
      return res.exit;
    }
    const { meta } = res;
    const omitted = meta.coverage?.omitted_files?.length ?? 0;
    if (omitted)
      process.stderr.write(
        `build-packet: warning: ${omitted} changed file(s) do NOT fit and will not be reviewed. The packet and the gate name them. For a change this large, audit the changed files instead: run-audit.cjs --baseline <baseline.json of the last audit>\n`,
      );
    process.stdout.write(
      opts.out
        ? `build-packet: ${meta.reviewed_files.length} files, profile ${meta.profile?.path ?? "none"}, known ${meta.known_ids.length}\n`
        : res.packet,
    );
    return 0;
  },
});

module.exports = {
  HOST_INSTRUCTIONS,
  build,
  hostInstructions,
  main,
  parseArgs,
};

if (require.main === module) process.exit(main());
