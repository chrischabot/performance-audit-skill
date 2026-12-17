#!/bin/sh
# Copy the skill read-only into every supported harness skills directory under HOME, then exec the command.
set -eu
for dir in .config/opencode/skills .claude/skills .codex/skills .gemini/config/skills .copilot/skills .omp/agent/skills; do
  mkdir -p "$HOME/$dir"
  if [ ! -e "$HOME/$dir/performance-audit" ]; then
    cp -R /opt/performance-audit "$HOME/$dir/performance-audit"
    chmod -R a-w "$HOME/$dir/performance-audit"
  fi
done
exec "$@"
