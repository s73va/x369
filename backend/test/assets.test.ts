import { test } from "node:test";
import assert from "node:assert/strict";
import { ASSETS, formatAmount, parseAmount, requireEnabledAsset } from "../src/assets.ts";

test("parses decimal amounts into exact minor units", () => {
  assert.equal(parseAmount("12.34", ASSETS.GBP), 1234n);
  assert.equal(parseAmount("12", ASSETS.USD), 1200n);
  assert.equal(parseAmount("0.5", ASSETS.USD), 50n);
  assert.equal(parseAmount("0.00000001", ASSETS.BTC), 1n);
  assert.equal(parseAmount("90071992547409.93", ASSETS.USD), 9007199254740993n);
});

test("rejects malformed amounts and extra decimals", () => {
  for (const bad of ["", "-1", "1.", ".5", "1e3", "abc", "1,000"]) {
    assert.throws(() => parseAmount(bad, ASSETS.GBP), { code: "invalid_amount" }, bad);
  }
  assert.throws(() => parseAmount("1.001", ASSETS.GBP), { code: "invalid_amount" });
});

test("formats minor units back to decimals", () => {
  assert.equal(formatAmount(1234n, ASSETS.GBP), "12.34");
  assert.equal(formatAmount(5n, ASSETS.USD), "0.05");
  assert.equal(formatAmount(-250n, ASSETS.USD), "-2.50");
  assert.equal(formatAmount(150000000n, ASSETS.BTC), "1.50000000");
});

test("only fiat is enabled for the first milestone", () => {
  assert.equal(requireEnabledAsset("GBP").code, "GBP");
  assert.equal(requireEnabledAsset("USD").code, "USD");
  for (const code of ["USDC", "XAU", "BTC", "ZEC"]) {
    assert.throws(() => requireEnabledAsset(code), { code: "asset_disabled" });
  }
  assert.throws(() => requireEnabledAsset("EUR"), { code: "unknown_asset" });
});
