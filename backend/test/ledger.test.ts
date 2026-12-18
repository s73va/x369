import { test } from "node:test";
import assert from "node:assert/strict";
import { Ledger } from "../src/ledger/ledger.ts";

async function setup() {
  const ledger = new Ledger();
  const bank = await ledger.openAccount({ kind: "system", ownerId: null, asset: "GBP", name: "Bank GBP" });
  const alice = await ledger.openAccount({ kind: "user", ownerId: "alice", asset: "GBP", name: "Alice" });
  const bob = await ledger.openAccount({ kind: "user", ownerId: "bob", asset: "GBP", name: "Bob" });
  await ledger.transfer({
    idempotencyKey: "fund-alice",
    description: "fund",
    postings: [
      { accountId: bank.id, amount: -10_000n },
      { accountId: alice.id, amount: 10_000n },
    ],
  });
  return { ledger, bank, alice, bob };
}

test("moves money and keeps the books balanced", async () => {
  const { ledger, bank, alice, bob } = await setup();
  await ledger.transfer({
    idempotencyKey: "p1",
    description: "lunch",
    postings: [
      { accountId: alice.id, amount: -2_500n },
      { accountId: bob.id, amount: 2_500n },
    ],
  });
  assert.equal(await ledger.balance(alice.id), 7_500n);
  assert.equal(await ledger.balance(bob.id), 2_500n);
  assert.equal(await ledger.balance(bank.id), -10_000n);
  assert.deepEqual(await ledger.trialBalance(), new Map([["GBP", 0n]]));
  const entries = await ledger.entries(alice.id);
  assert.deepEqual(entries.map((e) => [e.amount, e.balanceAfter]), [[10_000n, 10_000n], [-2_500n, 7_500n]]);
});

test("refuses transfers that do not add up to zero", async () => {
  const { ledger, alice, bob } = await setup();
  await assert.rejects(
    ledger.transfer({
      idempotencyKey: "bad",
      description: "",
      postings: [
        { accountId: alice.id, amount: -100n },
        { accountId: bob.id, amount: 99n },
      ],
    }),
    { code: "unbalanced_transfer" },
  );
  assert.equal(await ledger.balance(alice.id), 10_000n);
});

test("refuses to take a user account below zero, and writes nothing", async () => {
  const { ledger, alice, bob } = await setup();
  await assert.rejects(
    ledger.transfer({
      idempotencyKey: "too-much",
      description: "",
      postings: [
        { accountId: alice.id, amount: -10_001n },
        { accountId: bob.id, amount: 10_001n },
      ],
    }),
    { code: "insufficient_funds" },
  );
  assert.equal(await ledger.balance(alice.id), 10_000n);
  assert.equal(await ledger.balance(bob.id), 0n);
  assert.equal((await ledger.entries(bob.id)).length, 0);
});

test("refuses mixed currencies that do not balance per currency", async () => {
  const { ledger, alice } = await setup();
  const usd = await ledger.openAccount({ kind: "user", ownerId: "carol", asset: "USD", name: "Carol" });
  await assert.rejects(
    ledger.transfer({
      idempotencyKey: "fx",
      description: "",
      postings: [
        { accountId: alice.id, amount: -100n },
        { accountId: usd.id, amount: 100n },
      ],
    }),
    { code: "unbalanced_transfer" },
  );
});

test("allows a currency exchange through FX accounts when each currency balances", async () => {
  const { ledger, alice } = await setup();
  const fxGbp = await ledger.openAccount({ kind: "system", ownerId: null, asset: "GBP", name: "FX GBP" });
  const fxUsd = await ledger.openAccount({ kind: "system", ownerId: null, asset: "USD", name: "FX USD" });
  const carol = await ledger.openAccount({ kind: "user", ownerId: "carol", asset: "USD", name: "Carol" });
  await ledger.transfer({
    idempotencyKey: "fx-ok",
    description: "GBP 10 to USD 12.70",
    postings: [
      { accountId: alice.id, amount: -1_000n },
      { accountId: fxGbp.id, amount: 1_000n },
      { accountId: fxUsd.id, amount: -1_270n },
      { accountId: carol.id, amount: 1_270n },
    ],
  });
  assert.equal(await ledger.balance(carol.id), 1_270n);
  assert.deepEqual(await ledger.trialBalance(), new Map([["GBP", 0n], ["USD", 0n]]));
});

test("a retried request with the same idempotency key moves money once", async () => {
  const { ledger, alice, bob } = await setup();
  const request = {
    idempotencyKey: "retry-me",
    description: "rent",
    postings: [
      { accountId: alice.id, amount: -1_000n },
      { accountId: bob.id, amount: 1_000n },
    ],
  };
  const first = await ledger.transfer(request);
  const second = await ledger.transfer(request);
  assert.equal(second.id, first.id);
  assert.equal(await ledger.balance(bob.id), 1_000n);
});

test("the same idempotency key with a different transfer is refused", async () => {
  const { ledger, alice, bob } = await setup();
  await ledger.transfer({
    idempotencyKey: "k",
    description: "",
    postings: [
      { accountId: alice.id, amount: -1n },
      { accountId: bob.id, amount: 1n },
    ],
  });
  await assert.rejects(
    ledger.transfer({
      idempotencyKey: "k",
      description: "",
      postings: [
        { accountId: alice.id, amount: -2n },
        { accountId: bob.id, amount: 2n },
      ],
    }),
    { code: "idempotency_conflict" },
  );
});

test("reverses a transfer once, and not a reversal", async () => {
  const { ledger, alice, bob } = await setup();
  const payment = await ledger.transfer({
    idempotencyKey: "pay",
    description: "",
    postings: [
      { accountId: alice.id, amount: -3_000n },
      { accountId: bob.id, amount: 3_000n },
    ],
  });
  const reversal = await ledger.reverse(payment.id, "undo");
  assert.equal(reversal.reverses, payment.id);
  assert.equal(await ledger.balance(alice.id), 10_000n);
  assert.equal(await ledger.balance(bob.id), 0n);
  assert.equal((await ledger.reverse(payment.id, "undo")).id, reversal.id);
  await assert.rejects(ledger.reverse(payment.id, "undo-again"), { code: "already_reversed" });
  await assert.rejects(ledger.reverse(reversal.id, "undo-undo"), { code: "not_reversible" });
});

test("a reversal that would overdraw the recipient is refused", async () => {
  const { ledger, alice, bob } = await setup();
  const carol = await ledger.openAccount({ kind: "user", ownerId: "carol", asset: "GBP", name: "Carol" });
  const payment = await ledger.transfer({
    idempotencyKey: "pay",
    description: "",
    postings: [
      { accountId: alice.id, amount: -3_000n },
      { accountId: bob.id, amount: 3_000n },
    ],
  });
  await ledger.transfer({
    idempotencyKey: "spend",
    description: "",
    postings: [
      { accountId: bob.id, amount: -3_000n },
      { accountId: carol.id, amount: 3_000n },
    ],
  });
  await assert.rejects(ledger.reverse(payment.id, "undo"), { code: "insufficient_funds" });
});

test("rejects unknown accounts, single-sided and empty transfers", async () => {
  const { ledger, alice } = await setup();
  await assert.rejects(
    ledger.transfer({
      idempotencyKey: "x1",
      description: "",
      postings: [
        { accountId: alice.id, amount: -1n },
        { accountId: "nope", amount: 1n },
      ],
    }),
    { code: "account_not_found" },
  );
  await assert.rejects(
    ledger.transfer({
      idempotencyKey: "x2",
      description: "",
      postings: [
        { accountId: alice.id, amount: -1n },
        { accountId: alice.id, amount: 1n },
      ],
    }),
    { code: "invalid_transfer" },
  );
  await assert.rejects(
    ledger.transfer({ idempotencyKey: " ", description: "", postings: [] }),
    { code: "missing_idempotency_key" },
  );
});

test("stays balanced under many random transfers", async () => {
  const ledger = new Ledger();
  const bank = await ledger.openAccount({ kind: "system", ownerId: null, asset: "USD", name: "Bank" });
  const users = [];
  for (let i = 0; i < 5; i++) {
    users.push(await ledger.openAccount({ kind: "user", ownerId: `u${i}`, asset: "USD", name: `U${i}` }));
  }
  let seed = 42;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % n;
  };
  for (let i = 0; i < 2_000; i++) {
    const from = rand(6) === 0 ? bank : users[rand(5)]!;
    const to = users[rand(5)]!;
    try {
      await ledger.transfer({
        idempotencyKey: `t${i}`,
        description: "",
        postings: [
          { accountId: from.id, amount: -BigInt(rand(5_000) + 1) },
          { accountId: to.id, amount: 0n },
        ].map((p, idx, all) => (idx === 1 ? { ...p, amount: -all[0]!.amount } : p)),
      });
    } catch (error) {
      const code = (error as { code?: string }).code;
      assert.ok(code === "insufficient_funds" || code === "invalid_transfer", code);
    }
  }
  assert.deepEqual(await ledger.trialBalance(), new Map([["USD", 0n]]));
  for (const user of users) assert.ok((await ledger.balance(user.id)) >= 0n);
});
