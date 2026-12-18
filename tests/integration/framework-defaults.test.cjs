"use strict";

const path = require("node:path");
const assert = require("node:assert/strict");
const { describe } = require("node:test");
const { it } = require("node:test");
const fw = require("../../skills/performance-audit/framework-defaults.cjs");

const SKILL_DIR = path.join(__dirname, "../../skills/performance-audit");

describe("framework-defaults", () => {
  it("detects Cargo, Wrangler, Prisma, Next.js, and Vite supplements within byte limit", () => {
    const res = fw.frameworkSection(
      [
        { path: "Cargo.toml", text: "[package]\nname = 'app'\n" },
        { path: "prisma/schema.prisma", text: "model User { id Int @id }" },
        { path: "vite.config.ts", text: "export default { build: { sourcemap: true } };" },
      ],
      SKILL_DIR,
      "unit",
    );

    assert.equal(res.chosen.length, 3);
    assert.ok(res.chosen.some((c) => c.framework === "Rust (Cargo)"));
    assert.ok(res.chosen.some((c) => c.framework === "Prisma / ORM schemas"));
    assert.ok(res.chosen.some((c) => c.framework === "Vite" && c.supplement === true));
    assert.ok(Buffer.byteLength(res.text) <= fw.FRAMEWORK_LIMITS.bytes);
  });

  it("loads the defaults for a server configuration that never names them", () => {
    const chosen = (file, text) =>
      fw.frameworkSection([{ path: file, text }], SKILL_DIR, "unit").chosen.map((c) => c.framework);
    assert.deepEqual(chosen("postgresql.conf", "listen_addresses = '*'\n"), ["PostgreSQL (`postgresql.conf`)"]);
    assert.deepEqual(chosen("ops/redis.conf", "bind 0.0.0.0\n"), ["Redis / Valkey"]);
    assert.deepEqual(chosen("docker-compose.yml", "services:\n  web:\n    image: nginx\n"), []);
    assert.deepEqual(chosen("docker-compose.yml", "services:\n  c:\n    image: redis:7\n"), ["Redis / Valkey"]);
  });

  it("requires matching Imports when specified (Django vs plain python)", () => {
    const plain = fw.frameworkSection([{ path: "settings.py", text: "FOO = 1\n" }], SKILL_DIR, "unit");
    assert.equal(plain.chosen.length, 0);

    const django = fw.frameworkSection(
      [{ path: "app/settings.py", text: "INSTALLED_APPS = ['django.contrib.admin']\nDEBUG = True\n" }],
      SKILL_DIR,
      "unit",
    );
    assert.equal(django.chosen.length, 1);
    assert.equal(django.chosen[0].framework, "Django");
    assert.match(django.text, /CONN_MAX_AGE/);
  });
});
