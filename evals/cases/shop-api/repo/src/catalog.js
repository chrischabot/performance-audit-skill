"use strict";

const normalise = (sku) => sku.trim().toUpperCase();

function dedupeRows(rows) {
  const unique = [];
  for (const row of rows) {
    const sku = normalise(row.sku);
    if (!unique.some((u) => u.sku === sku)) unique.push({ ...row, sku });
  }
  return unique;
}

module.exports = { dedupeRows };
