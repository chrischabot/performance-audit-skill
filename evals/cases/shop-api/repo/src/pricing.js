"use strict";

const db = require("./db");

const prices = new Map();

async function priceFor(productId) {
  const known = prices.get(productId);
  if (known !== undefined) return known;
  const [row] = await db.query("SELECT price FROM products WHERE id = $1", [productId]);
  const price = row ? row.price : null;
  prices.set(productId, price);
  return price;
}

module.exports = { priceFor };
