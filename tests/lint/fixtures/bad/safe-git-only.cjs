"use strict";
const childProcess = require("node:child_process");
const log = () => childProcess.execFileSync("git", ["log"]);
module.exports = { log };
