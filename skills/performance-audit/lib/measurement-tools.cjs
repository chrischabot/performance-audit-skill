"use strict";

/** Detects the benchmark and test tooling an audited repository already has. */

const fs = require("node:fs");
const path = require("node:path");

const BENCH_FILES =
  /(^|\/)(bench|benches|benchmarks?|perf|k6|loadtest|lighthouse)[^/]*\.(js|ts|rs|go|py|sh|json|ya?ml)$|\.bench\.[cm]?[jt]sx?$|_bench\.go$/i;

/**
 * @param {string} repo
 * @param {string[]} allListed
 * @returns {import("./types").MeasurementTools}
 */
function detectMeasurementTools(repo, allListed) {
  /** @param {string} p */
  const has = (p) => fs.existsSync(path.join(repo, p));
  const benchFiles = allListed.filter((f) => BENCH_FILES.test(f)).slice(0, 15);
  /** @type {string[]} */
  const tools = [];
  if (has("package.json")) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      const scripts = pkg.scripts || {};
      if (Object.keys(scripts).some((k) => /bench|perf|profile|lighthouse|size/i.test(k)))
        tools.push("npm bench/perf scripts");
      for (const lib of [
        "vitest",
        "tinybench",
        "mitata",
        "benchmark",
        "autocannon",
        "size-limit",
        "@next/bundle-analyzer",
      ]) {
        if (deps[lib]) tools.push(lib);
      }
      if (scripts.test) tools.push(`test: npm test (${scripts.test})`);
    } catch (_) {
      /* ignore */
    }
  }
  if (has("Cargo.toml")) {
    const cargo = fs.readFileSync(path.join(repo, "Cargo.toml"), "utf8");
    if (/criterion|divan|\[\[bench\]\]/.test(cargo)) tools.push("cargo bench (criterion/divan)");
    else tools.push("cargo test / cargo bench");
  }
  if (has("go.mod")) tools.push("go test -bench=. -benchmem / pprof");
  if (has("pyproject.toml") || has("requirements.txt")) tools.push("pytest / pytest-benchmark / py-spy");
  return { benchFiles, tools };
}

module.exports = {
  detectMeasurementTools,
};
