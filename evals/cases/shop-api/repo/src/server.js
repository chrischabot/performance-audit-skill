"use strict";

const express = require("express");
const { listOrders } = require("./orders");
const { dedupeRows } = require("./catalog");
const { priceFor } = require("./pricing");
const { shippingZone } = require("./shipping");
const { loadConfig } = require("./config");

const config = loadConfig();
const app = express();
app.use(express.json({ limit: "20mb" }));

app.get("/customers/:id/orders", async (req, res) => {
  res.json(await listOrders(req.params.id));
});

app.post("/catalog/dedupe", (req, res) => {
  res.json({ rows: dedupeRows(req.body.rows) });
});

app.get("/products/:id/price", async (req, res) => {
  res.json({ price: await priceFor(req.params.id), zone: shippingZone(req.query.country) });
});

app.listen(config.port);
