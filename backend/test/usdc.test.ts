import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Ledger } from "../src/ledger/ledger.ts";
import { Payments } from "../src/payments.ts";
import { createApiServer } from "../src/http/server.ts";
import { BlockradarClient } from "../src/rails/blockradar.ts";
import { UsdcRail } from "../src/rails/usdc.ts";

const KEY = "k".repeat(40);
const BR_KEY = "blockradar-test-key";
const OUTSIDE = "0x2455eC6700092991Ce0782365A89d5Cd89c8Fa22";

/** A stand-in for Blockradar's API that records calls. */
function fakeBlockradar(options: { withdrawStatus?: number } = {}) {
  const calls: { path: string; body: any }[] = [];
  let n = 0;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(String(init.body));
    calls.push({ path, body });
    assert.equal((init.headers as Record<string, string>)["x-api-key"], BR_KEY);
    if (path.endsWith("/addresses")) {
      n += 1;
      return Response.json({ data: { id: `addr-${n}`, address: `0x${String(n).padStart(40, "a")}` } });
    }
    if (path.endsWith("/withdraw")) {
      if (options.withdrawStatus) return Response.json({ message: "Insufficient balance" }, { status: options.withdrawStatus });
      return Response.json({ data: { id: `br-wd-${calls.length}`, status: "PENDING", hash: null } });
    }
    return Response.json({ message: "no route" }, { status: 404 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

async function withServer(
  fake: ReturnType<typeof fakeBlockradar>,
  fn: (api: {
    call: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; json: any }>;
    webhook: (event: unknown, signature?: string) => Promise<{ status: number; json: any }>;
  }) => Promise<void>,
) {
  const ledger = new Ledger();
  const client = new BlockradarClient({ apiKey: BR_KEY, walletId: "w1", usdcAssetId: "usdc-1", chain: "base-sepolia", fetch: fake.fetchImpl });
  const rail = new UsdcRail(ledger, client);
  const server = createApiServer({
    ledger,
    payments: new Payments(ledger, { railAssets: new Set(["USDC"] as const) }),
    apiKey: KEY,
    usdc: { rail, verifySignature: client.verifySignature.bind(client) },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await fn({
      call: async (method, path, body, headers = {}) => {
        const res = await fetch(`${base}${path}`, {
          method,
          headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json", ...headers },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, json: await res.json() };
      },
      webhook: async (event, signature) => {
        const raw = JSON.stringify(event);
        const res = await fetch(`${base}/v1/webhooks/blockradar`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-blockradar-signature": signature ?? createHmac("sha512", BR_KEY).update(raw).digest("hex"),
          },
          body: raw,
        });
        return { status: res.status, json: await res.json() };
      },
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function deposit(id: string, addressId: string, amount: string, extra: Record<string, unknown> = {}) {
  return {
    event: "deposit.success",
    data: { id, amount, confirmed: true, status: "SUCCESS", network: "testnet", asset: { symbol: "USDC" }, address: { id: addressId }, ...extra },
  };
}

test("a USDC account gets a deposit address, and a confirmed deposit credits it once", async () => {
  const fake = fakeBlockradar();
  await withServer(fake, async ({ call, webhook }) => {
    const alice = await call("POST", "/v1/accounts", { ownerId: "alice", asset: "USDC" });
    assert.equal(alice.status, 201);
    assert.equal(alice.json.balance, "0.000000");
    assert.equal(alice.json.depositAddress, `0x${"1".padStart(40, "a")}`);
    assert.equal(alice.json.chain, "base-sepolia");
    assert.deepEqual(fake.calls[0]?.body.metadata, { x369AccountId: alice.json.id, x369OwnerId: "alice" });

    const first = await webhook(deposit("dep-1", "addr-1", "10.0"));
    assert.deepEqual(first.json, { received: true, result: "credited" });
    const again = await webhook(deposit("dep-1", "addr-1", "10.0"));
    assert.equal(again.status, 200);
    assert.equal((await call("GET", `/v1/accounts/${alice.json.id}`)).json.balance, "10.000000");
    assert.equal((await call("GET", `/v1/accounts/${alice.json.id}`)).json.depositAddress, alice.json.depositAddress);
  });
});

test("webhooks need a valid signature and ignore what isn't ours", async () => {
  const fake = fakeBlockradar();
  await withServer(fake, async ({ call, webhook }) => {
    const alice = (await call("POST", "/v1/accounts", { ownerId: "alice", asset: "USDC" })).json;
    assert.equal((await webhook(deposit("dep-x", "addr-1", "5"), "00ff")).status, 401);
    assert.equal((await webhook(deposit("d2", "addr-unknown", "5"))).json.result, "ignored_unknown_address");
    assert.equal((await webhook(deposit("d3", "addr-1", "5", { network: "mainnet" }))).json.result, "ignored_mainnet");
    assert.equal((await webhook(deposit("d4", "addr-1", "5", { confirmed: false }))).json.result, "ignored_unconfirmed");
    assert.equal((await webhook({ event: "deposit.processing", data: { id: "d5" } })).json.result, "ignored");
    assert.equal((await call("GET", `/v1/accounts/${alice.id}`)).json.balance, "0.000000");
  });
});

test("users pay each other in USDC off-chain, then withdraw on-chain", async () => {
  const fake = fakeBlockradar();
  await withServer(fake, async ({ call, webhook }) => {
    const alice = (await call("POST", "/v1/accounts", { ownerId: "alice", asset: "USDC" })).json;
    const bob = (await call("POST", "/v1/accounts", { ownerId: "bob", asset: "USDC" })).json;
    await webhook(deposit("dep-1", "addr-1", "25"));

    const pay = await call("POST", "/v1/payments", { fromAccountId: alice.id, toAccountId: bob.id, amount: "7.5" }, { "idempotency-key": "p1" });
    assert.equal(pay.status, 201);
    assert.equal(fake.calls.filter((c) => c.path.endsWith("/withdraw")).length, 0);

    const body = { accountId: bob.id, toAddress: OUTSIDE, amount: "5" };
    const wd = await call("POST", "/v1/usdc/withdrawals", body, { "idempotency-key": "w1" });
    assert.equal(wd.status, 201);
    assert.equal(wd.json.status, "PENDING");
    assert.equal(wd.json.amount, "5.000000");
    const retry = await call("POST", "/v1/usdc/withdrawals", body, { "idempotency-key": "w1" });
    assert.equal(retry.json.id, wd.json.id);
    const sends = fake.calls.filter((c) => c.path === "/v1/wallets/w1/withdraw");
    assert.equal(sends.length, 1);
    assert.deepEqual(
      { assetId: sends[0]?.body.assetId, address: sends[0]?.body.address, amount: sends[0]?.body.amount, reference: sends[0]?.body.reference },
      { assetId: "usdc-1", address: OUTSIDE, amount: "5.000000", reference: wd.json.id },
    );
    assert.equal((await call("GET", `/v1/accounts/${bob.id}`)).json.balance, "2.500000");

    const done = await webhook({ event: "withdraw.success", data: { id: "br-wd-x", reference: wd.json.id, hash: "0xabc", network: "testnet" } });
    assert.equal(done.json.result, "withdrawal_confirmed");
    const view = await call("GET", `/v1/usdc/withdrawals/${wd.json.id}`);
    assert.deepEqual([view.json.status, view.json.hash], ["SUCCESS", "0xabc"]);
  });
});

test("a failed withdrawal is refunded, whether refused at once or reported later", async () => {
  const refused = fakeBlockradar({ withdrawStatus: 400 });
  await withServer(refused, async ({ call, webhook }) => {
    const alice = (await call("POST", "/v1/accounts", { ownerId: "alice", asset: "USDC" })).json;
    await webhook(deposit("dep-1", "addr-1", "3"));
    const wd = await call("POST", "/v1/usdc/withdrawals", { accountId: alice.id, toAddress: OUTSIDE, amount: "2" }, { "idempotency-key": "w1" });
    assert.equal(wd.status, 502);
    assert.equal(wd.json.error.code, "rail_error");
    assert.equal((await call("GET", `/v1/accounts/${alice.id}`)).json.balance, "3.000000");
  });

  const later = fakeBlockradar();
  await withServer(later, async ({ call, webhook }) => {
    const alice = (await call("POST", "/v1/accounts", { ownerId: "alice", asset: "USDC" })).json;
    await webhook(deposit("dep-1", "addr-1", "3"));
    const wd = (await call("POST", "/v1/usdc/withdrawals", { accountId: alice.id, toAddress: OUTSIDE, amount: "2" }, { "idempotency-key": "w1" })).json;
    assert.equal((await call("GET", `/v1/accounts/${alice.id}`)).json.balance, "1.000000");
    const failed = { event: "withdraw.failed", data: { id: "x", reference: wd.id, network: "testnet" } };
    assert.equal((await webhook(failed)).json.result, "withdrawal_refunded");
    await webhook(failed);
    assert.equal((await call("GET", `/v1/accounts/${alice.id}`)).json.balance, "3.000000");
    assert.equal((await call("GET", `/v1/usdc/withdrawals/${wd.id}`)).json.status, "FAILED");
  });
});

test("USDC can't be topped up with sandbox money, can't overdraw, and needs a real address", async () => {
  await withServer(fakeBlockradar(), async ({ call }) => {
    const alice = (await call("POST", "/v1/accounts", { ownerId: "alice", asset: "USDC" })).json;
    const topUp = await call("POST", "/v1/sandbox/deposits", { accountId: alice.id, amount: "5" }, { "idempotency-key": "d1" });
    assert.equal(topUp.json.error.code, "onchain_deposit_only");
    const broke = await call("POST", "/v1/usdc/withdrawals", { accountId: alice.id, toAddress: OUTSIDE, amount: "1" }, { "idempotency-key": "w1" });
    assert.equal(broke.json.error.code, "insufficient_funds");
    const bad = await call("POST", "/v1/usdc/withdrawals", { accountId: alice.id, toAddress: "not an address", amount: "1" }, { "idempotency-key": "w2" });
    assert.equal(bad.json.error.code, "invalid_address");
  });
});

test("without Blockradar, USDC stays off", async () => {
  const ledger = new Ledger();
  const server = createApiServer({ ledger, payments: new Payments(ledger), apiKey: KEY });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const headers = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };
    const open = await fetch(`${base}/v1/accounts`, { method: "POST", headers, body: JSON.stringify({ ownerId: "a", asset: "USDC" }) });
    assert.equal((await open.json()).error.code, "asset_disabled");
    const hook = await fetch(`${base}/v1/webhooks/blockradar`, { method: "POST", body: "{}" });
    assert.equal(hook.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
