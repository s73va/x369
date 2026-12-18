import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { Ledger } from "../src/ledger/ledger.ts";
import { Payments } from "../src/payments.ts";
import { createApiServer } from "../src/http/server.ts";

const KEY = "k".repeat(40);

async function withServer(fn: (call: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; json: any }>) => Promise<void>) {
  const ledger = new Ledger();
  const server = createApiServer({ ledger, payments: new Payments(ledger), apiKey: KEY });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(async (method, path, body, headers = {}) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, json: await res.json() };
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("two sandbox users fund an account and pay each other", async () => {
  await withServer(async (call) => {
    const alice = await call("POST", "/v1/accounts", { ownerId: "alice", asset: "GBP" });
    const bob = await call("POST", "/v1/accounts", { ownerId: "bob", asset: "GBP" });
    assert.equal(alice.status, 201);
    assert.equal(alice.json.balance, "0.00");

    const deposit = await call("POST", "/v1/sandbox/deposits", { accountId: alice.json.id, amount: "100.00" }, { "idempotency-key": "d1" });
    assert.equal(deposit.status, 201);

    const pay = { fromAccountId: alice.json.id, toAccountId: bob.json.id, amount: "25.50", description: "dinner" };
    const first = await call("POST", "/v1/payments", pay, { "idempotency-key": "p1" });
    const retry = await call("POST", "/v1/payments", pay, { "idempotency-key": "p1" });
    assert.equal(first.status, 201);
    assert.equal(retry.json.id, first.json.id);

    assert.equal((await call("GET", `/v1/accounts/${alice.json.id}`)).json.balance, "74.50");
    assert.equal((await call("GET", `/v1/accounts/${bob.json.id}`)).json.balance, "25.50");

    const entries = await call("GET", `/v1/accounts/${bob.json.id}/entries`);
    assert.deepEqual(entries.json.entries.map((e: any) => e.amount), ["25.50"]);

    const reversal = await call("POST", `/v1/transfers/${first.json.id}/reverse`, {}, { "idempotency-key": "r1" });
    assert.equal(reversal.status, 201);
    assert.equal((await call("GET", `/v1/accounts/${bob.json.id}`)).json.balance, "0.00");
  });
});

test("rejects bad requests with clear error codes", async () => {
  await withServer(async (call) => {
    assert.equal((await call("GET", "/v1/accounts/x", undefined, { authorization: "Bearer wrong" })).status, 401);
    assert.equal((await call("POST", "/v1/accounts", { ownerId: "a", asset: "BTC" })).json.error.code, "asset_disabled");

    const a = (await call("POST", "/v1/accounts", { ownerId: "a", asset: "USD" })).json;
    const b = (await call("POST", "/v1/accounts", { ownerId: "b", asset: "USD" })).json;
    const g = (await call("POST", "/v1/accounts", { ownerId: "g", asset: "GBP" })).json;

    const noKey = await call("POST", "/v1/payments", { fromAccountId: a.id, toAccountId: b.id, amount: "1.00" });
    assert.equal(noKey.json.error.code, "missing_idempotency_key");

    const broke = await call("POST", "/v1/payments", { fromAccountId: a.id, toAccountId: b.id, amount: "1.00" }, { "idempotency-key": "x" });
    assert.equal(broke.status, 422);
    assert.equal(broke.json.error.code, "insufficient_funds");

    const fx = await call("POST", "/v1/payments", { fromAccountId: a.id, toAccountId: g.id, amount: "1.00" }, { "idempotency-key": "y" });
    assert.equal(fx.json.error.code, "asset_mismatch");

    const tooPrecise = await call("POST", "/v1/payments", { fromAccountId: a.id, toAccountId: b.id, amount: "1.001" }, { "idempotency-key": "z" });
    assert.equal(tooPrecise.json.error.code, "invalid_amount");

    assert.equal((await call("GET", "/v1/nothing")).status, 404);
  });
});

test("health check needs no key", async () => {
  await withServer(async (call) => {
    const res = await call("GET", "/health", undefined, { authorization: "" });
    assert.deepEqual(res.json, { status: "ok", environment: "sandbox" });
  });
});
