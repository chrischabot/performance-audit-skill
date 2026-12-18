#!/usr/bin/env sh
# The one verification gate. CI runs this same script, so a local pass predicts a CI pass.
set -eu
cd "$(dirname "$0")/.."
PATH="$PWD/node_modules/.bin:$PATH"
RUFF="uvx ruff@0.17.7"

run_step() {
  label="$1"
  shift
  printf '\n==> %s\n' "$label"
  if ! "$@"; then
    printf '\nFAILED: %s\nRerun: %s\n' "$label" "$*" >&2
    exit 1
  fi
}

run_step "Format and lint (JavaScript, JSON)" biome check .
# shellcheck disable=SC2086 # the version pin is one word of its own
run_step "Format (Python)"                 $RUFF format --check skills tests
# shellcheck disable=SC2086
run_step "Lint (Python)"                   $RUFF check skills tests
run_step "Lint (shell)"                    shellcheck scripts/ready.sh containers/run.sh containers/entrypoint.sh
run_step "Lint (workflows)"                actionlint .github/workflows/ci.yml skills/performance-audit/diff-review/examples/github-actions.yml skills/performance-audit/unit-review/examples/github-actions.yml
run_step "Types (tsc strict)"              tsc -p .
run_step "Repository rules"                node scripts/lint/rules.cjs
run_step "Module size, escapes, stray docs" node scripts/lint/shape.cjs
run_step "Hidden characters and jargon"    node scripts/lint/text.cjs
run_step "Import layers and cycles"        depcruise --config .dependency-cruiser.cjs skills scripts evals/run.cjs benchmarks
run_step "Unused exports"                  node scripts/lint/dead-exports.cjs
run_step "Unused files and dependencies"   knip --include files,dependencies,unlisted
run_step "Secrets in history"              gitleaks git --no-banner --redact .
run_step "Secrets in working changes"      gitleaks dir --no-banner --redact --config .gitleaks.toml .
run_step "Known vulnerabilities"           npm audit --omit=optional --audit-level=high
run_step "Tests (random order)"            node --test --test-randomize "tests/**/*.test.cjs"
run_step "Tests (Python)"                  python3 -B -m unittest discover -s tests/integration -p "test_*.py"
run_step "Scaling benchmarks"              node benchmarks/scaling.cjs

printf '\nAll checks passed.\n'
