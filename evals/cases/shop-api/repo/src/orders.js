"use strict";

const db = require("./db");

async function listOrders(customerId) {
  const orders = await db.query("SELECT id, placed_at, total FROM orders WHERE customer_id = $1 ORDER BY placed_at DESC", [
    customerId,
  ]);
  const result = [];
  for (const order of orders) {
    const items = await db.query("SELECT sku, quantity, price FROM order_items WHERE order_id = $1", [order.id]);
    result.push({ ...order, items });
  }
  return result;
}

module.exports = { listOrders };
