# Running audits in a disposable container

Use this container kit when you want a reproducible, isolated environment for read-only codebase audits, deep six-phase profiling runs, or Apply-mode benchmark verification without exposing your host home directory or credentials.

## Why

- **Read-only repository mount by default:** `/audit/repo` is mounted read-only while audit artifacts write only to `/audit/out`.
- **Clean home directory:** `$HOME` is an empty tmpfs; the entrypoint installs a read-only copy of the skill into every supported harness skills directory.
- **Minimal privileges:** drops all Linux capabilities (`--cap-drop ALL`), enables `no-new-privileges`, sets memory/CPU/PID limits, and passes only the explicitly named provider API key environment variables (never on the command line).

## Build

From the root of `performance-audit-skill`:

```bash
# Base image (Node 22, git, and the skill scripts)
docker build -f containers/Dockerfile -t performance-audit .

# With a pinned coding-agent CLI (replace <version> with an exact version)
docker build -f containers/Dockerfile -t performance-audit \
  --build-arg HARNESS_NPM=@anthropic-ai/claude-code@<version> .
```

Use `--build-arg EXTRA_PACKAGES="python3 ..."` when a target repository's tests or benchmarks need extra system packages.

## Run

```bash
# Interactive shell inside the container (/audit/repo read-only, /audit/out writable)
containers/run.sh /path/to/target-repo /tmp/perf-audit-out

# Run a single script directly
containers/run.sh /path/to/target-repo /tmp/perf-audit-out -- \
  node /opt/performance-audit/advise.cjs --repo /audit/repo
```

For Apply mode or local benchmark edits against a disposable clone, opt into a writable repo mount explicitly:

```bash
PERFORMANCE_AUDIT_WRITABLE_REPO=1 containers/run.sh /path/to/disposable-clone /tmp/perf-audit-out
```

Works with Podman too: set `CONTAINER_ENGINE=podman`.
