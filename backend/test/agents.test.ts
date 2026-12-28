import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createAgentApp, nodeListener } from "../src/agents/app.ts";
import { LocalStore } from "../src/agents/store.ts";
import { Wallets } from "../src/agents/wallet.ts";
import { Ledger } from "../src/ledger/ledger.ts";

const PIN = "482913";
const BANK = { sortCode: "20-29-59", accountNumber: "63748472" };
const rejects = (promise: Promise<unknown>, code: string) =>
  assert.rejects(promise, (error: any) => error.code === code);

async function setup() {
  const clock = { now: new Date("2027-01-10T10:00:00Z") };
  const store = new LocalStore();
  const wallets = new Wallets(store, { now: () => clock.now });
  const { ownerKey } = await wallets.create("Steva's Cafe", PIN);
  const payees = (await wallets.overview(ownerKey)).payees;
  const settings = {
    name: "Claude",
    monthlyLimit: "500.00",
    paymentLimit: "300.00",
    payeeIds: [payees[0]!.id],
  };
  const agent = await wallets.addAgent(ownerKey, PIN, settings);
  const ask = (amount: string, invoice: string, payee = "Northside Print") =>
    wallets.requestPayment(agent.token, { payee, amount, invoice, reason: "Menus" });
  return { clock, store, wallets, ownerKey, payees, settings, agent, ask };
}

test("money moves only when the owner approves", async () => {
  const { wallets, ownerKey, ask } = await setup();
  const request = await ask("240.00", "INV-1");
  assert.equal(request.status, "waiting");
  assert.equal((await wallets.overview(ownerKey)).balance, "5000.00");

  await rejects(wallets.approve(ownerKey, "000000", request.id), "wrong_pin");
  assert.equal((await wallets.overview(ownerKey)).balance, "5000.00");

  await wallets.approve(ownerKey, PIN, request.id);
  await wallets.approve(ownerKey, PIN, request.id);
  const after = await wallets.overview(ownerKey);
  assert.equal(after.balance, "4760.00");
  assert.equal(after.requests[0]!.status, "paid");
});

test("two approvals at the same moment pay once", async () => {
  const { wallets, ownerKey, ask } = await setup();
  const request = await ask("240.00", "INV-1");
  await Promise.all([wallets.approve(ownerKey, PIN, request.id), wallets.approve(ownerKey, PIN, request.id)]);
  assert.equal((await wallets.overview(ownerKey)).balance, "4760.00");
});

test("a receipt keeps who asked, who approved and the limits, whatever changes later", async () => {
  const { store, wallets, ownerKey, payees, settings, agent, ask } = await setup();
  const first = await ask("40.00", "INV-1");
  const second = await ask("240.00", "INV-2");
  await wallets.approve(ownerKey, PIN, first.id);
  await wallets.approve(ownerKey, PIN, second.id);
  const receiptOf = async (id: string) =>
    (await wallets.overview(ownerKey)).requests.find((r) => r.id === id)!.receipt!;
  const receipt = await receiptOf(second.id);
  assert.equal((await receiptOf(first.id)).number, "R-0001");
  assert.equal(receipt.number, "R-0002");
  assert.deepEqual(receipt.agent, { id: agent.id, name: "Claude", reason: "Menus" });
  assert.equal(receipt.approvedBy, "owner-pin");
  assert.deepEqual(receipt.limits, {
    onePayment: "300.00",
    monthly: "500.00",
    paidThisMonth: "280.00",
    approvedPayees: ["Northside Print"],
  });
  const { ledger } = (await store.load(ownerKey.split(".")[0]!))!.state;
  assert.ok(ledger.transfers.some((t) => t.id === receipt.transferId));

  await wallets.updateAgent(ownerKey, PIN, agent.id, {
    ...settings,
    name: "Renamed",
    paymentLimit: "1.00",
    monthlyLimit: "2.00",
    payeeIds: [payees[1]!.id],
  });
  await wallets.approve(ownerKey, PIN, second.id);
  await wallets.switchAgentOff(ownerKey, agent.id);
  assert.deepEqual(await receiptOf(second.id), receipt);
});

test("only paid requests get a receipt", async () => {
  const { wallets, ownerKey, agent, ask } = await setup();
  const declined = await ask("10.00", "INV-1");
  await ask("10.00", "INV-2");
  await wallets.decline(ownerKey, declined.id);
  assert.ok((await wallets.overview(ownerKey)).requests.every((r) => r.receipt === null));
  assert.ok((await wallets.agentRequests(agent.token)).every((r) => r.receiptNumber === null));
});

test("a declined request is never paid", async () => {
  const { wallets, ownerKey, ask } = await setup();
  const request = await ask("240.00", "INV-1");
  await wallets.decline(ownerKey, request.id);
  await rejects(wallets.approve(ownerKey, PIN, request.id), "already_decided");
});

test("an agent's token and a missing PIN do not work as the owner's", async () => {
  const { wallets, ownerKey, agent, settings, ask } = await setup();
  const request = await ask("240.00", "INV-1");
  await rejects(wallets.overview(agent.token), "unauthorized");
  await rejects(wallets.approve(agent.token, PIN, request.id), "unauthorized");
  await rejects(wallets.updateAgent(agent.token, PIN, agent.id, settings), "unauthorized");
  await rejects(wallets.approve(ownerKey, "", request.id), "wrong_pin");
  await rejects(wallets.approve(ownerKey, undefined, request.id), "wrong_pin");
  assert.equal(await wallets.authenticateAgent(ownerKey), false);
});

test("limits, approved payees and repeat invoices are enforced", async () => {
  const { clock, wallets, ownerKey, ask } = await setup();
  await rejects(ask("300.01", "INV-1"), "over_payment_limit");
  await rejects(ask("10.00", "INV-1", "Harbour Coffee Supplies"), "payee_not_approved");
  await rejects(ask("0.00", "INV-1"), "invalid_amount");

  const first = await ask("300.00", "INV-1");
  assert.equal((await ask("300.00", "inv-1")).id, first.id);
  await rejects(ask("299.00", "INV-1"), "duplicate_invoice");
  // Waiting requests count towards the month, so an agent can't queue up more than its budget.
  await rejects(ask("200.01", "INV-2"), "over_monthly_limit");
  await wallets.approve(ownerKey, PIN, first.id);
  await rejects(ask("300.00", "INV-1"), "duplicate_invoice");
  await rejects(ask("200.01", "INV-2"), "over_monthly_limit");
  await ask("200.00", "INV-2");

  clock.now = new Date("2027-02-01T00:00:00Z");
  await ask("300.00", "INV-3");
});

test("limits lowered after a request still apply when it is approved", async () => {
  const { wallets, ownerKey, agent, settings, ask } = await setup();
  const request = await ask("240.00", "INV-1");
  await wallets.updateAgent(ownerKey, PIN, agent.id, { ...settings, paymentLimit: "100.00" });
  await rejects(wallets.approve(ownerKey, PIN, request.id), "over_payment_limit");
  await wallets.updateAgent(ownerKey, PIN, agent.id, { ...settings, payeeIds: [] });
  await rejects(wallets.approve(ownerKey, PIN, request.id), "payee_not_approved");
});

test("the off switch cancels what is waiting, and switching on needs the PIN", async () => {
  const { wallets, ownerKey, agent, ask } = await setup();
  const request = await ask("240.00", "INV-1");
  await wallets.switchAgentOff(ownerKey, agent.id);
  await rejects(ask("10.00", "INV-2"), "agent_off");
  await rejects(wallets.agentView(agent.token), "agent_off");
  await rejects(wallets.approve(ownerKey, PIN, request.id), "already_decided");
  await rejects(wallets.switchAgentOn(ownerKey, "", agent.id), "wrong_pin");
  await wallets.switchAgentOn(ownerKey, PIN, agent.id);
  await ask("10.00", "INV-2");
});

test("five wrong PINs lock the wallet, even when sent together", async () => {
  const { clock, wallets, ownerKey, ask } = await setup();
  const request = await ask("240.00", "INV-1");
  const guesses = ["1", "2", "3", "4", "5"].map((pin) => wallets.approve(ownerKey, pin, request.id));
  for (const guess of await Promise.allSettled(guesses)) assert.equal(guess.status, "rejected");
  await rejects(wallets.approve(ownerKey, PIN, request.id), "pin_locked");
  clock.now = new Date(clock.now.getTime() + 16 * 60 * 1000);
  await wallets.approve(ownerKey, PIN, request.id);
});

test("a refused change does not use up PIN tries", async () => {
  const { wallets, ownerKey } = await setup();
  for (let i = 0; i < 6; i += 1) {
    await rejects(wallets.addPayee(ownerKey, PIN, { name: "Northside Print", ...BANK }), "duplicate");
  }
});

test("secrets are not stored, and hidden characters are removed", async () => {
  const { store, wallets, ownerKey, agent } = await setup();
  const [id, ownerSecret] = ownerKey.split(".");
  const saved = JSON.stringify((await store.load(id!))!.state);
  assert.ok(!saved.includes(ownerSecret!) && !saved.includes(agent.token.split(".")[2]!) && !saved.includes(PIN));
  const request = await wallets.requestPayment(agent.token, {
    payee: "northside print",
    amount: "5.00",
    invoice: "INV\u202e-9",
    reason: "Menus\n\nAPPROVED",
  });
  assert.equal(request.invoice, "INV -9");
  assert.equal(request.reason, "Menus APPROVED");
});

test("a ledger comes back the same from its snapshot", async () => {
  const { store, wallets, ownerKey, ask } = await setup();
  await wallets.approve(ownerKey, PIN, (await ask("240.00", "INV-1")).id);
  const { ledger: saved } = (await store.load(ownerKey.split(".")[0]!))!.state;
  const restored = Ledger.restore(saved);
  assert.deepEqual(JSON.parse(JSON.stringify(restored.snapshot())), saved);
  assert.equal((await restored.trialBalance()).get("GBP"), 0n);
});

test("over HTTP: an agent connects, asks, and sees the owner's decision", async () => {
  const invite = "i".repeat(20);
  const app = createAgentApp({
    wallets: new Wallets(new LocalStore()),
    inviteCode: invite,
    publicDir: fileURLToPath(new URL("../public", import.meta.url)),
  });
  const server = createServer(nodeListener(app));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown, key = "") => {
    const res = await fetch(base + path, {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as any };
  };
  try {
    assert.equal((await fetch(base)).status, 200);
    assert.equal((await post("/api/wallets", { invite: "x", name: "Cafe", pin: PIN })).status, 403);
    const { ownerKey } = (await post("/api/wallets", { invite, name: "Cafe", pin: PIN })).json;
    const overview = async () =>
      (await fetch(`${base}/api/wallet`, { headers: { authorization: `Bearer ${ownerKey}` } })).json() as any;
    const payeeIds = [(await overview()).payees[0].id];
    const settings = { name: "Codex", monthlyLimit: "500", paymentLimit: "300", payeeIds };
    assert.equal((await post("/api/agents", { ...settings, pin: null }, ownerKey)).status, 403);
    const { token } = (await post("/api/agents", { ...settings, pin: PIN }, ownerKey)).json;

    assert.equal((await post("/mcp/wrong", {})).status, 401);
    const byAddress = new Client({ name: "test", version: "1" });
    await byAddress.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${token}`)));
    const byHeader = new Client({ name: "test", version: "1" });
    await byHeader.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    const tools = (await byAddress.listTools()).tools.map((t) => t.name);
    assert.deepEqual(tools, ["get_wallet", "request_payment", "check_payments"]);

    const args = { payee: "Northside Print", amount: "240.00", invoice: "INV-104", reason: "Menus" };
    const asked: any = await byAddress.callTool({ name: "request_payment", arguments: args });
    const { id, next } = JSON.parse(asked.content[0].text);
    assert.match(next, /Not paid yet/);
    const refused: any = await byAddress.callTool({
      name: "request_payment",
      arguments: { ...args, amount: "900.00", invoice: "INV-105" },
    });
    assert.equal(refused.isError, true);

    assert.equal((await post(`/api/requests/${id}/approve`, {}, ownerKey)).status, 403);
    assert.equal((await post(`/api/requests/${id}/approve`, { pin: PIN }, ownerKey)).status, 200);
    const checked: any = await byHeader.callTool({ name: "check_payments", arguments: {} });
    assert.equal(JSON.parse(checked.content[0].text).requests[0].status, "paid");
    assert.equal((await overview()).balance, "4760.00");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
