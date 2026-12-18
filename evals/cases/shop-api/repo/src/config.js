"use strict";

const fs = require("node:fs");
const path = require("node:path");

function loadConfig() {
  const file = path.join(__dirname, "../config.json");
  const base = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  return { port: 3000, ...base };
}

module.exports = { loadConfig };
