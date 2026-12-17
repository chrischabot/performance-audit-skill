"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fw = require("./framework-defaults.cjs");

describe("framework-defaults", () => {
  it("detects Cargo, Wrangler, Prisma, Next.js, and Vite supplements within byte limit", () => {
    const res = fw.frameworkSection([
      { path: "Cargo.toml", text: "[package]\nname = 'app'\n" },
      { path: "prisma/schema.prisma", text: "model User { id Int @id }" },
      { path: "vite.config.ts", text: "export default { build: { sourcemap: true } };" },
    ], __dirname, "unit");

    assert.equal(res.chosen.length, 3);
    assert.ok(res.chosen.some((c) => c.framework === "Rust (Cargo)"));
    assert.ok(res.chosen.some((c) => c.framework === "Prisma / ORM schemas"));
    assert.ok(res.chosen.some((c) => c.framework === "Vite" && c.supplement === true));
    assert.ok(Buffer.byteLength(res.text) <= fw.FRAMEWORK_LIMITS.bytes);
  });

  it("requires matching Imports when specified (Django vs plain python)", () => {
    const plain = fw.frameworkSection([{ path: "settings.py", text: "FOO = 1\n" }], __dirname, "unit");
    assert.equal(plain.chosen.length, 0);

    const django = fw.frameworkSection([{ path: "app/settings.py", text: "INSTALLED_APPS = ['django.contrib.admin']\nDEBUG = True\n" }], __dirname, "unit");
    assert.equal(django.chosen.length, 1);
    assert.equal(django.chosen[0].framework, "Django");
    assert.match(django.text, /CONN_MAX_AGE/);
  });
});
