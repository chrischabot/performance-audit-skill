#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const { fenceFor } = require("./sanitize.cjs");
const { gitTarget } = require("./safe-git.cjs");
const outside = (file) => file.split("/").includes("..");
const block = (text) => `${fenceFor(text)}\n${text}\n${fenceFor(text)}`;
module.exports = { block, fs, gitTarget, outside };
if (require.main === module) process.exit(0);
