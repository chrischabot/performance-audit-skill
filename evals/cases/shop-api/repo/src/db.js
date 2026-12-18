"use strict";

const { Pool } = require("pg");

const pool = new Pool({ max: 20, connectionTimeoutMillis: 2000, statement_timeout: 5000 });

module.exports = { query: (text, params) => pool.query(text, params).then((r) => r.rows) };
