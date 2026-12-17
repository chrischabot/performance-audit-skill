# Disposable container image for running performance audits cleanly.
# Contains Node 22, git, the skill, and optionally one pinned coding-agent CLI.
# No credentials are baked into the image; containers/run.sh passes named env vars at runtime.
#
# Build from the root of the repository:
#   docker build -f containers/Dockerfile -t performance-audit .
#   docker build -f containers/Dockerfile -t performance-audit --build-arg HARNESS_NPM=@anthropic-ai/claude-code@<version> .
FROM node:22-slim

ARG EXTRA_PACKAGES=""
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git $EXTRA_PACKAGES \
 && rm -rf /var/lib/apt/lists/*

# Optional coding-agent CLI (pin an exact version, e.g. opencode-ai@x.y.z or @anthropic-ai/claude-code@x.y.z).
ARG HARNESS_NPM=""
RUN if [ -n "$HARNESS_NPM" ]; then npm install -g $HARNESS_NPM && npm cache clean --force; fi

# Copy the skill files into an immutable read-only location. The entrypoint copies them
# read-only into each supported harness skills directory inside the container's tmpfs HOME.
COPY skills/performance-audit /opt/performance-audit
COPY containers/entrypoint.sh /usr/local/bin/performance-audit-entrypoint
RUN chmod -R a+rX /opt/performance-audit && chmod 755 /usr/local/bin/performance-audit-entrypoint \
 && git config --system --add safe.directory /audit/repo

ENV PERFORMANCE_AUDIT_CONTAINER=1
USER node
WORKDIR /home/node
ENTRYPOINT ["/usr/local/bin/performance-audit-entrypoint"]
CMD ["bash"]
