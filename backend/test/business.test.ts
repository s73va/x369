import { test } from "node:test";
import assert from "node:assert/strict";
import { AirwallexSandbox } from "../src/agents/airwallex.ts";
import { LocalStore } from "../src/agents/store.ts";
import { Wallets } from "../src/agents/wallet.ts";

const PIN = "482913";
const PIN_2 = "775201";
const NORTHSIDE = { sortCode: "20-29-59", accountNumber: "63748472" };
const NEW_BANK = { sortCode: "10-79-99", accountNumber: "88837491" };
const rejects = (promise: Promise<unknown>, code: string) =>
  assert.rejects(promise, (error: any) => error.code === code);

/** Stands in for Airwallex, following its documented requests, answers and status order. */
function fakeAirwallex() {
  const transfers = new Map<string, any>();
  const fake = {
    transfers,
    calls: [] as string[],
    logins: 0,
    lastBody: null as any,
    nameMatch: "FULL_MATCH",
    /** Runs instead of the normal answer to a create call. */
    onCreate: null as null | ((make: () => any) => Response),
    simulate: true,
    fetch: (async (input: any, init: any) => {
      const url = new URL(String(input));
      assert.equal(url.origin, "https://api.sandbox.airwallex.com");
      fake.calls.push(`${init.method} ${url.pathname}`);
      const body = init.body ? JSON.parse(init.body) : null;
      if (url.pathname === "/api/v1/authentication/login") {
        fake.logins += 1;
        if (init.headers["x-api-key"] !== "key") return Response.json({ code: "credentials_invalid" }, { status: 401 });
        return Response.json({ token: "token" }, { status: 201 });
      }
      assert.equal(init.headers.authorization, "Bearer token");
      if (url.pathname === "/api/v1/beneficiaries/verify_account") {
        return Response.json({ code: "VERIFIED", details: { account_name_match_result: fake.nameMatch } });
      }
      if (url.pathname === "/api/v1/transfers/create") {
        fake.lastBody = body;
        const old = [...transfers.values()].find((t) => t.request_id === body.request_id);
        if (old) return Response.json({ code: "duplicate_request_id", details: { id: old.id } }, { status: 400 });
        const make = () => {
          const made = { id: `tr-${transfers.size + 1}`, request_id: body.request_id, status: "PROCESSING" };
          transfers.set(made.id, made);
          return made;
        };
        return fake.onCreate ? fake.onCreate(make) : Response.json(make(), { status: 201 });
      }
      if (url.pathname === "/api/v1/transfers") {
        assert.equal(url.searchParams.get("page"), "0");
        const id = url.searchParams.get("request_id");
        return Response.json({ items: [...transfers.values()].filter((t) => t.request_id === id) });
      }
      const step = /^\/api\/v1\/simulation\/transfers\/([^/]+)\/transition$/.exec(url.pathname);
      if (step) {
        if (!fake.simulate) return Response.json({ code: "unauthorized" }, { status: 403 });
        transfers.get(step[1]!).status = body.next_status;
        return Response.json(transfers.get(step[1]!));
      }
      return Response.json(transfers.get(url.pathname.split("/").at(-1)!));
    }) as typeof fetch,
  };
  return fake;
}

async function setup({ connected = false, joined = true, apiKey = "key" } = {}) {
  const clock = { now: new Date("2027-01-10T10:00:00Z") };
  const airwallex = fakeAirwallex();
  const rail = connected ? new AirwallexSandbox({ clientId: "client", apiKey }, airwallex.fetch) : null;
  const wallets = new Wallets(new LocalStore(), { now: () => clock.now, rail });
  const { ownerKey } = await wallets.create("Cafe", PIN);
  const view = () => wallets.overview(ownerKey);
  const northside = (await view()).payees[0]!;
  const settings = {
    name: "Claude",
    monthlyLimit: "5000.00",
    paymentLimit: "2000.00",
    payeeIds: (await view()).payees.map((p) => p.id),
  };
  const agent = await wallets.addAgent(ownerKey, PIN, settings);
  const ask = (amount: string, invoice: string, extra: object = NORTHSIDE) =>
    wallets.requestPayment(agent.token, { payee: "Northside Print", amount, invoice, reason: "Menus", ...extra });
  let secondKey = "";
  if (joined) {
    secondKey = (await wallets.inviteApprover(ownerKey, PIN, "Priya")).key;
    await wallets.joinAsApprover(secondKey, PIN_2);
  }
  const request = async (id: string) => (await view()).requests.find((r) => r.id === id)!;
  return { clock, airwallex, wallets, ownerKey, secondKey, northside, settings, agent, ask, view, request };
}

test("a large payment needs two different people", async () => {
  const { wallets, ownerKey, secondKey, ask, view, request } = await setup();
  const small = await ask("500.00", "INV-1");
  assert.equal((await wallets.approve(ownerKey, PIN, small.id)).status, "paid");

  const large = await ask("500.01", "INV-2");
  assert.equal((await wallets.approve(ownerKey, PIN, large.id)).status, "waiting");
  assert.equal((await wallets.approve(ownerKey, PIN, large.id)).status, "waiting");
  assert.equal((await view()).balance, "4500.00");
  await rejects(wallets.approve(secondKey, PIN, large.id), "wrong_pin");
  assert.equal((await wallets.approve(secondKey, PIN_2, large.id)).status, "paid");
  assert.equal((await view()).balance, "3999.99");
  const { receipt } = await request(large.id);
  assert.equal(receipt!.approvedBy, "two-people");
  assert.deepEqual(receipt!.approvals!.map((a) => a.name), ["Owner", "Priya"]);
});

test("without a second person, a large payment waits", async () => {
  const { wallets, ownerKey, ask } = await setup({ joined: false });
  const large = await ask("900.00", "INV-1");
  assert.equal((await wallets.approve(ownerKey, PIN, large.id)).status, "waiting");
});

test("the owner can't get around the second person", async () => {
  const { wallets, ownerKey, secondKey } = await setup();
  await rejects(wallets.inviteApprover(ownerKey, PIN, "Me again"), "already_joined");
  await rejects(wallets.joinAsApprover(secondKey, "111111"), "already_joined");
  await rejects(wallets.setTwoPeopleOver(ownerKey, PIN, "900.00"), "cannot_loosen");
  await wallets.setTwoPeopleOver(ownerKey, PIN, "100.00");
  await rejects(wallets.setTwoPeopleOver(ownerKey, PIN, "500.00"), "cannot_loosen");
});

test("the second person can approve and decline, and nothing else", async () => {
  const { wallets, secondKey, settings, agent, northside, ask } = await setup();
  await rejects(wallets.updateAgent(secondKey, PIN_2, agent.id, settings), "unauthorized");
  await rejects(wallets.addPayee(secondKey, PIN_2, { name: "X", ...NEW_BANK }), "unauthorized");
  await rejects(wallets.updatePayee(secondKey, PIN_2, northside.id, NEW_BANK), "unauthorized");
  await rejects(wallets.setTwoPeopleOver(secondKey, PIN_2, "1.00"), "unauthorized");
  await rejects(wallets.approve(agent.token, PIN, (await ask("1.00", "INV-1")).id), "unauthorized");
  await wallets.decline(secondKey, (await ask("2.00", "INV-2")).id);
  assert.deepEqual((await wallets.overview(secondKey)).me, { role: "approver", name: "Priya", needsPin: false });
});

test("a link that has not been used yet can't approve or decline", async () => {
  const { wallets, ownerKey, ask } = await setup({ joined: false });
  const old = (await wallets.inviteApprover(ownerKey, PIN, "Priya")).key;
  const { key } = await wallets.inviteApprover(ownerKey, PIN, "Priya");
  const { id } = await ask("10.00", "INV-1");
  await rejects(wallets.overview(old), "unauthorized");
  await rejects(wallets.approve(key, PIN, id), "pin_needed");
  await rejects(wallets.decline(key, id), "pin_needed");
});

test("different bank details on the invoice stop the payment", async () => {
  const { wallets, ownerKey, secondKey, northside, ask, request } = await setup();
  const { id } = await ask("50.00", "INV-1", NEW_BANK);
  assert.equal((await request(id)).checks.find((c) => c.level === "stop") !== undefined, true);
  await rejects(wallets.approve(ownerKey, PIN, id), "check_failed");

  // The supplier really has moved bank: the owner saves it, and then two people are needed.
  await wallets.updatePayee(ownerKey, PIN, northside.id, { accountName: "Northside Print", ...NEW_BANK });
  assert.equal((await wallets.approve(ownerKey, PIN, id)).status, "waiting");
  assert.equal((await wallets.approve(secondKey, PIN_2, id)).status, "paid");
  assert.equal((await request(id)).receipt!.paidTo!.accountNumber, "88837491");
  const next = await ask("60.00", "INV-2", NEW_BANK);
  assert.equal((await wallets.approve(ownerKey, PIN, next.id)).status, "paid");
});

test("changing bank details throws away earlier approvals", async () => {
  const { wallets, ownerKey, secondKey, northside, ask, request } = await setup();
  const { id } = await ask("900.00", "INV-1", {});
  await wallets.approve(secondKey, PIN_2, id);
  await wallets.updatePayee(ownerKey, PIN, northside.id, { accountName: "Northside Print", ...NEW_BANK });
  assert.equal((await request(id)).approvals.length, 0);
  assert.equal((await wallets.approve(ownerKey, PIN, id)).status, "waiting");
});

test("new suppliers, supplier limits and likely repeats are caught", async () => {
  const { wallets, ownerKey, northside, settings, agent, ask, request } = await setup();
  await rejects(wallets.addPayee(ownerKey, PIN, { name: "Acme" }), "invalid_bank");
  const acme = await wallets.addPayee(ownerKey, PIN, { name: "Acme", ...NEW_BANK, limit: "80.00" });
  await wallets.updateAgent(ownerKey, PIN, agent.id, { ...settings, payeeIds: [northside.id, acme.id] });
  await rejects(ask("80.01", "A-1", { payee: "Acme" }), "over_supplier_limit");
  const first = await ask("80.00", "A-1", { payee: "Acme" });
  assert.equal((await request(first.id)).peopleNeeded, 2);

  await ask("50.00", "INV-1");
  const again = await ask("50.00", "INV-1B");
  assert.match((await request(again.id)).checks.map((c) => c.text).join(), /Same amount as invoice INV-1,/);
});

test("an approved payment goes out through Airwallex and gets a receipt when it arrives", async () => {
  const { airwallex, wallets, ownerKey, agent, ask, view, request } = await setup({ connected: true });
  const { id } = await ask("240.00", "INV/104");
  assert.equal((await wallets.approve(ownerKey, PIN, id)).status, "sending");
  assert.equal((await view()).balance, "4760.00");
  assert.equal((await request(id)).receipt, null);
  await rejects(ask("240.00", "INV/104"), "duplicate_invoice");
  const { beneficiary, ...order } = airwallex.lastBody;
  assert.deepEqual(order, {
    request_id: id,
    transfer_amount: "240.00",
    transfer_currency: "GBP",
    source_currency: "GBP",
    transfer_method: "LOCAL",
    reason: "goods_purchased",
    reference: "INV104",
  });
  assert.equal(beneficiary.bank_details.account_routing_value1, "202959");

  await wallets.approve(ownerKey, PIN, id);
  assert.equal((await wallets.checkPayout(ownerKey, id)).status, "sending");
  assert.equal((await wallets.agentRequests(agent.token))[0]!.status, "paid");
  assert.deepEqual((await request(id)).receipt!.payout, { provider: "Airwallex sandbox", id: "tr-1" });
  assert.equal(airwallex.transfers.size, 1);
  assert.equal(airwallex.logins, 1);
});

test("if Airwallex refuses, the money comes back and the invoice can be asked for again", async () => {
  const { airwallex, wallets, ownerKey, ask, view, request } = await setup({ connected: true });
  airwallex.onCreate = () => Response.json({ code: "validation_failed", message: "Bad sort code" }, { status: 400 });
  const { id } = await ask("240.00", "INV-1");
  assert.equal((await wallets.approve(ownerKey, PIN, id)).status, "failed");
  assert.match((await request(id)).problem!, /Bad sort code/);
  assert.equal((await view()).balance, "5000.00");
  await rejects(wallets.approve(ownerKey, PIN, id), "already_decided");
  airwallex.onCreate = null;
  assert.equal((await wallets.approve(ownerKey, PIN, (await ask("240.00", "INV-1")).id)).status, "sending");
});

test("wrong Airwallex keys never lose the money", async () => {
  const { wallets, ownerKey, ask, view } = await setup({ connected: true, apiKey: "wrong" });
  assert.equal((await wallets.approve(ownerKey, PIN, (await ask("240.00", "INV-1")).id)).status, "failed");
  assert.equal((await view()).balance, "5000.00");
});

for (const made of [true, false]) {
  test(`when Airwallex's answer is lost and the payout was ${made ? "" : "not "}made, it is paid once`, async () => {
    const { clock, airwallex, wallets, ownerKey, ask, view } = await setup({ connected: true });
    airwallex.onCreate = (make) => {
      if (made) make();
      throw new TypeError("connection lost");
    };
    const { id } = await ask("240.00", "INV-1");
    assert.equal((await wallets.approve(ownerKey, PIN, id)).status, "sending");
    airwallex.onCreate = null;
    const creates = () => airwallex.calls.filter((c) => c.endsWith("/create")).length;

    // Too soon: the first try might still be running.
    await wallets.checkPayout(ownerKey, id);
    assert.equal(creates(), 1);
    clock.now = new Date(clock.now.getTime() + 61_000);
    await Promise.all([wallets.checkPayout(ownerKey, id), wallets.checkPayout(ownerKey, id)]);
    assert.equal(creates(), made ? 1 : 2);
    assert.equal(airwallex.transfers.size, 1);
    for (let i = 0; i < 3; i += 1) await wallets.checkPayout(ownerKey, id);
    assert.equal((await view()).requests[0]!.status, "paid");
    assert.equal((await view()).balance, "4760.00");
  });
}

test("a payout that fails later is refunded once", async () => {
  const { airwallex, wallets, ownerKey, ask, view } = await setup({ connected: true });
  const { id } = await ask("240.00", "INV-1");
  await wallets.approve(ownerKey, PIN, id);
  airwallex.transfers.get("tr-1").status = "FAILED";
  await Promise.all([wallets.checkPayout(ownerKey, id), wallets.checkPayout(ownerKey, id)]);
  assert.equal((await view()).requests[0]!.status, "failed");
  assert.equal((await view()).balance, "5000.00");
});

test("without permission to simulate, a payout just stays on its way", async () => {
  const { airwallex, wallets, ownerKey, ask } = await setup({ connected: true });
  airwallex.simulate = false;
  const { id } = await ask("240.00", "INV-1");
  await wallets.approve(ownerKey, PIN, id);
  assert.equal((await wallets.checkPayout(ownerKey, id)).status, "sending");
});

test("an account in another name needs two people", async () => {
  const { airwallex, wallets, ownerKey, northside, ask, request } = await setup({ connected: true });
  airwallex.nameMatch = "NO_MATCH";
  await wallets.updatePayee(ownerKey, PIN, northside.id, { accountName: "Northside Print", ...NORTHSIDE });
  const { checks, peopleNeeded } = await request((await ask("10.00", "INV-1")).id);
  assert.ok(checks.some((c) => /different name/.test(c.text)));
  assert.equal(peopleNeeded, 2);
});

test("the accounts file has paid invoices only, and can't run formulas", async () => {
  const { wallets, ownerKey, ask } = await setup();
  await wallets.approve(ownerKey, PIN, (await ask("240.00", '=cmd|"x", 1')).id);
  await ask("10.00", "INV-2");
  assert.deepEqual((await wallets.exportCsv(ownerKey)).split("\r\n"), [
    "Date,Amount,Payee,Description,Reference",
    `10/01/2027,-240.00,Northside Print,"Invoice =cmd|""x"", 1, x369 receipt R-0001","'=cmd|""x"", 1"`,
  ]);
});
