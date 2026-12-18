"use strict";

const ZONES = [
  { zone: "domestic", countries: ["GB"] },
  { zone: "europe", countries: ["DE", "FR", "NL", "BE", "ES", "IT"] },
  { zone: "america", countries: ["US", "CA"] },
];

function shippingZone(country) {
  for (const { zone, countries } of ZONES) {
    for (const c of countries) if (c === country) return zone;
  }
  return "world";
}

module.exports = { shippingZone };
