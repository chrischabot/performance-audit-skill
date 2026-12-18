# Diff review mode

Diff review mode reviews **one change** — a pull request, merge request, branch, or uncommitted worktree — for performance regressions introduced, reopened, or amplified by that change. It uses one read-only agent in a single bounded pass, optionally followed by a second-check skeptic on blocking findings.

## How it works

1. **`diff-review/build-packet.cjs`** inspects the git diff (`base..head` or `WORKTREE`), skips lockfiles/vendored/generated/binary/test/doc files, attaches `PERFORMANCE-PROFILE.md`, universal classes (`PERFORMANCE-CLASSES.md`), matching companion domain files (Parts 4–13), matching framework performance defaults (`FRAMEWORK-DEFAULTS.md`), optional org context (`.performance-audit/context.md`), and any known findings from `baseline.json` in the changed files.
2. **One read-only agent** inspects every hunk (removed lines first — looking for dropped limits, caches, batching, indexes, timeouts, or bounds — then added/changed hot paths) and returns one JSON object conforming to `diff-review/review-schema.json`.
3. **`diff-review/gate.cjs`** validates the JSON, verifies `file:line` against the checkout, applies the severity/confidence/scope gate policy, and emits a Markdown PR/MR comment, SARIF 2.1.0, GitLab Code Quality JSON, normalised JSON, and optional GitHub workflow annotations.

## Quick start (local session or CI)

```bash
# 1. Build the packet (use --head WORKTREE for uncommitted changes)
node "$SKILL_DIR/diff-review/build-packet.cjs" \
  --repo . --base origin/main --head HEAD \
  --baseline "$OUT/baseline.json" \
  --out "$OUT/packet.md" --meta "$OUT/meta.json"

# Exit 10 means nothing reviewable changed.

# 2. Run one read-only agent on $OUT/packet.md (marker === CHANGE DATA ===)
# Save raw reply to $OUT/reply.json

# 3. Evaluate gate and write reports
node "$SKILL_DIR/diff-review/gate.cjs" \
  --input "$OUT/reply.json" --meta "$OUT/meta.json" --repo . \
  --fail-on high --min-confidence medium \
  --markdown "$OUT/comment.md" \
  --sarif "$OUT/perf-diff.sarif" \
  --codequality "$OUT/codequality.json" \
  --json "$OUT/result.json"
```

### Optional second check on blocking findings

Run step 3 with `--check-packet "$OUT/check.md" --packet "$OUT/packet.md"`. When something would block the change, `gate.cjs` exits `3` and writes `$OUT/check.md`. A finding with `high` confidence is checked too: confidence is what the first reviewer says about its own work. Run a fresh read-only agent on `$OUT/check.md` (marker `=== FINDINGS TO CHECK ===`), save its reply to `$OUT/verdicts.json`, and run `gate.cjs` again with `--verdicts "$OUT/verdicts.json"`.

In the diff gate, a second-check verdict of `confirmed` keeps the finding blocking (using the checker's severity if adjusted), while both `refuted` and `unclear` unblock the PR gate (with `refuted` also omitted from SARIF, Code Quality, and GitHub annotations).

## Gate policy and exit codes

- `0`: pass (no blocking findings, full diff coverage, all blocking locations verified).
- `1`: at least one blocking finding at or above `--fail-on` (default `high`) and `--min-confidence` (default `medium`), within `--scope` (`any | file | hunk`).
- `2`: missing/malformed agent output or usage/file error (never treated as pass; clears stale SARIF/Code Quality/JSON outputs and writes a "Not completed" Markdown report).
- `3`: something would block the change, and `--check-packet` asked for a second check first.
- `4`: no verified blocking findings, but either an otherwise-blocking finding failed `file:line` location verification against the repository, or the diff exceeded `--max-diff-bytes` so coverage is partial (`--allow-partial` overrides diff truncation only, never unverified locations).

## Change classifications

Every diff finding classifies how the change relates to the bottleneck:

- **`introduced`**: new or changed code creates the bottleneck (e.g., an N+1 query, O(n^2) loop, synchronous I/O on an async handler, unbounded map, or unstable LLM prompt prefix).
- **`reopened`**: the change removes, weakens, or bypasses an existing performance safeguard (a `LIMIT`, index, batch loader, cache, timeout, backpressure bound, memoisation, or lazy import).
- **`amplified`**: the change moves pre-existing slow work onto a hotter path, raises its call frequency, places it inside a loop, or feeds it larger/unbounded input.

## Inside an existing reviewer

`diff-review/instructions.host.md` is a pre-rendered copy of `diff-review/instructions.md` (with `prompt-parts.md` expanded) for host PR reviewers that inject their own diff context. Regenerate it after any prompt edit with:

```bash
node "$SKILL_DIR/diff-review/build-packet.cjs" --write-host-instructions
```

## CI examples

See [diff-review/examples/github-actions.yml](diff-review/examples/github-actions.yml) and [diff-review/examples/gitlab-ci.yml](diff-review/examples/gitlab-ci.yml).
