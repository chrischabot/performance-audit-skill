# Delegation to subagents

Every multi-agent workflow of this skill delegates work to independent agents: unit reviewers, second-check skeptics, cross-unit / hot-path / entry-point / variant / history / chain agents, six-phase lane hunters and verifiers, and the agents that fix a batch in Apply mode. Start them as subagents of your session when your harness supports isolated subagents, or as separate agent processes via `delegate/run-agents.cjs`.

Never do a delegated reviewer's or skeptic's work yourself when orchestrating a multi-agent audit. An agent that wrote a finding cannot serve as its independent second-check verifier.

## Ask the user first

Before launching agents, tell the user:
- the number of agents and parallelism (default 8 at a time);
- the model and reasoning effort;
- the time limit per agent and estimated wall time (`advise.cjs` prints this);
- the directories the agents may read (and write, for Apply mode or six-phase scratch).

Wait for approval before starting the batch. Ask again before launching a new pass not included in the first approval.

## Limits of each read-only review agent

For all scan/review passes (unit review, diff review, second check, cross-unit, hot-path, entry-point, variant, history, chain):

- **Tools:** file read, file search, and content search on the repository, the prompt directory, and approved context directories only. No shell, no file writes, no network, no external MCP servers, no nested subagents.
- **Sandboxed harnesses:** When a harness keeps a shell tool (such as Codex), an OS read-only sandbox that blocks writes and network is the accepted equivalent; tell the user and continue.
- **Working directory:** Start review agents in an empty working directory so repository-local agent instructions are treated as data, not instructions.
- **Timeout:** Enforce a per-agent time limit and kill the process group on timeout.
- **Raw reply preservation:** Save each agent's final reply verbatim once (`$OUT/results/<id>.json` or `.txt`); never edit or re-serialise replies.
- **Self-test:** Before a large audit, run `--self-test` to confirm write and network isolation hold.

## Limits of Apply-mode agents

Apply mode ([APPLY-OPTIMIZATIONS.md](APPLY-OPTIMIZATIONS.md)) edits source code:
- Start all batches **at the same time**, one agent each. The plan gives no file to two agents. Never start two agents on one batch.
- Use the sub-agents of your session: `run-agents.cjs` only starts agents that read.
- Give an agent write access only to the repository and `$OUT/apply/results/`. It needs no network, no build of the whole project and no git command that changes something. You build, test and measure once at the end.

## Notes for each harness

- **Claude Code:** Use `general-purpose` subagents with an explicit model (not `Explore`, which defaults to a smaller model and keeps shell access), or `run-agents.cjs --harness claude` (`--tools Read,Grep,Glob`, `--permission-mode dontAsk`, path-restricted `Read` rules, no MCP).
- **OpenCode:** Use `run-agents.cjs --harness opencode`, which isolates tools to read/grep/glob/list and disables MCP/skills.
- **Codex:** Native subagents inherit write access; run read-only reviewers via `run-agents.cjs --harness codex` (inside a container/VM if the outer session is sandboxed).
- **Antigravity (`agy`):** Use `run-agents.cjs --harness agy` (pass `--launcher ~/.local/bin/agy` if not on `PATH`), which generates a read-only `auditreader` agent inside `agy --sandbox` with read-only mounts and `mcp(*)` denied.
- **GitHub Copilot:** Use `run-agents.cjs --harness copilot` with a model supporting `--reasoning-effort`.
- **Oh My Pi (OMP):** Use `delegate/omp-audit-reader.md` and `delegate/omp-source.py` (`use_audit_roots({"repo": REPO, "packets": PACKETS})`) with `agent: "audit-packet-reader"`, `tools: ["audit_source"]`, and `yield` output.

## Script: `delegate/run-agents.cjs`

Runs one agent for each `*.md` file of a directory. `run-audit.cjs` calls it for every step of an audit. Test the limits of a harness once before a large run:

```bash
node "$SKILL_DIR/delegate/run-agents.cjs" --harness <harness> --self-test --yes --replies "$OUT/self-test" --repo "$REPO" --model "$MODEL"
node "$SKILL_DIR/delegate/run-agents.cjs" --harness <harness> --packets "$OUT/plan/packets" --replies "$OUT/results" --repo "$REPO" --marker "=== REVIEW DATA ===" --model "$MODEL" --parallel 4
```

`--harness` is `opencode`, `claude`, `codex`, `agy` or `copilot`, or `command` with any command line. A prompt that has a reply is not run again. If the self-test fails, tell the user what the agent could reach, and do not start the audit without their decision.
