import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { ASSETS, LedgerError, formatAmount, parseAmount } from "../assets.ts";
import { Ledger } from "../ledger/ledger.ts";
import type { LedgerSnapshot } from "../ledger/types.ts";
import { Payments } from "../payments.ts";
import { PayoutRefused, type NameCheck, type Payout, type PayoutRail } from "./airwallex.ts";
import {
  DEFAULT_TWO_PEOPLE_OVER,
  parseBankNumbers,
  peopleNeeded,
  runChecks,
  type BankDetails,
  type Check,
} from "./checks.ts";
import { StoreConflict, type WalletStore } from "./store.ts";

// A business wallet that AI agents can ask to pay from. Test money only.
//
// The rule everything here protects: an agent can only ASK. Paying, raising a
// limit, adding a payee and switching an agent back on all need the owner's
// PIN, which no agent is ever given. Actions that only make things safer
// (declining, switching an agent off) need just the owner's link.
//
// Larger or riskier payments need a second person, who has their own link and
// PIN. Once they have joined, the owner alone can't loosen that rule.

const GBP = ASSETS.GBP;
const OPENING_BALANCE = "5000.00";
/** Made-up suppliers. The account numbers are the ones Pay.UK publishes for testing. */
const SAMPLE_PAYEES = [
  { name: "Northside Print", sortCode: "202959", accountNumber: "63748472" },
  { name: "Harbour Coffee Supplies", sortCode: "089999", accountNumber: "66374958" },
  { name: "Bright Web Studio", sortCode: "107999", accountNumber: "88837491" },
];
const MAX_AGENTS = 10;
const MAX_PAYEES = 50;
const MAX_WAITING = 20;
const MAX_REQUESTS = 500;
const PIN_TRIES = 5;
const PIN_LOCK_MS = 15 * 60 * 1000;
/** Longer than one try at a payout can take, so two tries never overlap. */
const PAYOUT_TRY_MS = 60 * 1000;

/** sending: approved, and on its way through Airwallex. failed: the money came back. */
export type RequestStatus = "waiting" | "sending" | "paid" | "failed" | "declined" | "cancelled";

export interface Payee {
  id: string;
  name: string;
  accountId: string;
  /** Payees added before bank details existed have none, and can't be paid until they do. */
  bank?: BankDetails;
  /** Set when details are added or changed, and cleared once a payment to them goes through. */
  bankChangedAt?: string | null;
  nameCheck?: NameCheck;
  /** The most for one payment, in pence. */
  limit?: string | null;
  sample?: boolean;
}

interface Pin {
  salt: string;
  hash: string;
  fails: number;
  lockedUntil: number;
}

interface Approver {
  id: string;
  name: string;
  keyHash: string;
  /** null until they open their link and choose one. */
  pin: Pin | null;
}

interface Approval {
  /** "owner" or the second person's id. */
  by: string;
  name: string;
  at: string;
}

interface Agent {
  id: string;
  name: string;
  tokenHash: string;
  on: boolean;
  /** Pence, as strings. */
  monthlyLimit: string;
  paymentLimit: string;
  payeeIds: string[];
  createdAt: string;
  lastSeenAt: string | null;
}

export interface PaymentRequest {
  id: string;
  agentId: string;
  payeeId: string;
  amount: string;
  invoice: string;
  reason: string;
  status: RequestStatus;
  createdAt: string;
  decidedAt: string | null;
  /** Bank details the agent read from the invoice. Only compared, never paid to. */
  bankGiven?: { sortCode: string; accountNumber: string } | null;
  approvals?: Approval[];
  /** Set once, when paid. Payments made before receipts existed have none. */
  receipt?: Receipt;
  payout?: {
    bank: BankDetails;
    transferId: string;
    /** When x369 last tried to send it. */
    triedAt: string;
    /** Airwallex's id, once we know it. */
    id: string | null;
    detail: string;
    /** Becomes the receipt when the payout arrives. */
    receipt: Omit<Receipt, "number" | "payout">;
  };
  /** Why it failed, for people to read. */
  problem?: string;
}

/**
 * What was true at the moment a payment was approved. It is a copy, not a set of
 * links to the agent and its limits, so changing those later can't rewrite it.
 */
export interface Receipt {
  number: string;
  business: string;
  payee: string;
  amount: string;
  invoice: string;
  /** The name is the owner's own label. x369 has not checked who runs the agent. */
  agent: { id: string; name: string; reason: string };
  approvedBy: "owner-pin" | "second-person-pin" | "two-people";
  /** Receipts from before two-person approval have neither of these. */
  approvals?: { name: string; at: string }[];
  checks?: Check[];
  paidTo?: BankDetails;
  /** null when it only moved inside the test wallet. */
  payout?: { provider: "Airwallex sandbox"; id: string } | null;
  limits: {
    onePayment: string;
    monthly: string;
    /** Including this payment. */
    paidThisMonth: string;
    approvedPayees: string[];
  };
  askedAt: string;
  paidAt: string;
  transferId: string;
}

export interface WalletState {
  id: string;
  name: string;
  ownerKeyHash: string;
  pin: Pin;
  accountId: string;
  ledger: LedgerSnapshot;
  payees: Payee[];
  agents: Agent[];
  requests: PaymentRequest[];
  approver?: Approver;
  /** Payments above this many pence need two people. */
  twoPeopleOver?: string;
}

export interface Caller {
  walletId: string;
  secret: string;
}

export interface AgentSettings {
  name: string;
  monthlyLimit: string;
  paymentLimit: string;
  payeeIds: string[];
}

export interface PayeeSettings {
  name: string;
  accountName: string;
  sortCode: string;
  accountNumber: string;
  limit: string;
}

export class Wallets {
  readonly #store: WalletStore;
  readonly #now: () => Date;
  readonly #rail: PayoutRail | null;

  /** Without a rail, payments only move between made-up accounts inside the wallet. */
  constructor(store: WalletStore, options: { now?: () => Date; rail?: PayoutRail | null } = {}) {
    this.#store = store;
    this.#rail = options.rail ?? null;
    this.#now = options.now ?? (() => new Date());
  }

  // ---- Owner -------------------------------------------------------------

  /** Opens a wallet with test money and three made-up suppliers. */
  async create(nameInput: unknown, pin: unknown): Promise<{ ownerKey: string }> {
    const name = text(nameInput, "Business name", 60);
    const savedPin = newPin(pin);
    const id = randomBytes(12).toString("hex");
    const secret = newSecret();
    const ledger = new Ledger({ now: this.#now });
    const payments = new Payments(ledger);
    const account = await payments.openUserAccount(`wallet:${id}`, "GBP", name);
    await payments.sandboxDeposit(account.id, parseAmount(OPENING_BALANCE, GBP), "opening-balance");
    const payees: Payee[] = [];
    for (const { name: payee, ...numbers } of SAMPLE_PAYEES) {
      payees.push({
        ...(await openPayee(payments, payee)),
        bank: { accountName: payee, ...numbers },
        sample: true,
      });
    }
    await this.#store.save(
      {
        id,
        name,
        ownerKeyHash: sha256(secret),
        pin: savedPin,
        accountId: account.id,
        ledger: ledger.snapshot(),
        payees,
        agents: [],
        requests: [],
      },
      null,
    );
    return { ownerKey: `${id}.${secret}` };
  }

  /** Everything the page shows the owner or the second person. Never includes a secret. */
  async overview(key: string) {
    const { state, by } = await this.#loadAsPerson(key);
    const balance = await this.#ledger(state).balance(state.accountId);
    return {
      name: state.name,
      balance: money(balance),
      me: by === "owner" ? { role: "owner" } : { role: "approver", name: by.name, needsPin: !by.pin },
      airwallex: this.#rail !== null,
      twoPeopleOver: money(state.twoPeopleOver ?? DEFAULT_TWO_PEOPLE_OVER),
      approver: state.approver ? { name: state.approver.name, joined: state.approver.pin !== null } : null,
      payees: state.payees.map((p) => ({
        id: p.id,
        name: p.name,
        bank: p.bank ?? null,
        bankChanged: Boolean(p.bankChangedAt),
        limit: p.limit ? money(p.limit) : null,
      })),
      agents: state.agents.map((agent) => ({
        id: agent.id,
        name: agent.name,
        on: agent.on,
        monthlyLimit: money(agent.monthlyLimit),
        paymentLimit: money(agent.paymentLimit),
        payeeIds: agent.payeeIds,
        paidThisMonth: money(this.#paidThisMonth(state, agent.id)),
        lastSeenAt: agent.lastSeenAt,
      })),
      requests: state.requests
        .map((r) => {
          const checks = r.status === "waiting" ? runChecks(state, r) : [];
          return {
            ...requestView(state, r),
            receipt: r.receipt ?? null,
            checks,
            peopleNeeded: peopleNeeded(checks),
            approvals: (r.approvals ?? []).map(({ name, at }) => ({ name, at })),
            approvedByMe: (r.approvals ?? []).some((a) => a.by === (by === "owner" ? by : by.id)),
            payoutDetail: r.payout?.detail ?? null,
          };
        })
        .reverse(),
    };
  }

  /** Adds an agent. Its token is returned once and only its hash is kept. */
  async addAgent(ownerKey: string, pin: unknown, input: Partial<AgentSettings>) {
    const secret = newSecret();
    const id = randomBytes(6).toString("hex");
    return this.#asOwner(ownerKey, pin, (state) => {
      if (state.agents.length >= MAX_AGENTS) {
        throw new LedgerError("too_many", `A wallet can have ${MAX_AGENTS} agents`);
      }
      state.agents.push({
        id,
        tokenHash: sha256(secret),
        on: true,
        createdAt: this.#now().toISOString(),
        lastSeenAt: null,
        ...agentSettings(state, input),
      });
      return { id, token: `${state.id}.${id}.${secret}` };
    });
  }

  async updateAgent(ownerKey: string, pin: unknown, agentId: string, input: Partial<AgentSettings>) {
    await this.#asOwner(ownerKey, pin, (state) => {
      Object.assign(findAgent(state, agentId), agentSettings(state, input));
    });
  }

  /** Switching off needs no PIN, so it is instant in an emergency. Waiting requests are cancelled. */
  async switchAgentOff(ownerKey: string, agentId: string) {
    await this.#asOwner(ownerKey, null, (state) => {
      findAgent(state, agentId).on = false;
      for (const request of state.requests) {
        if (request.agentId === agentId && request.status === "waiting") {
          request.status = "cancelled";
          request.decidedAt = this.#now().toISOString();
        }
      }
    });
  }

  async switchAgentOn(ownerKey: string, pin: unknown, agentId: string) {
    await this.#asOwner(ownerKey, pin, (state) => {
      findAgent(state, agentId).on = true;
    });
  }

  async addPayee(ownerKey: string, pin: unknown, input: Partial<PayeeSettings>) {
    const name = text(input.name, "Supplier name", 60);
    const details = await this.#payeeDetails(ownerKey, input, name);
    return this.#asOwner(ownerKey, pin, async (state) => {
      if (state.payees.length >= MAX_PAYEES) {
        throw new LedgerError("too_many", `A wallet can have ${MAX_PAYEES} suppliers`);
      }
      if (state.payees.some((p) => sameText(p.name, name))) {
        throw new LedgerError("duplicate", `${name} is already on your list`);
      }
      const ledger = this.#ledger(state);
      const payee = { ...(await openPayee(new Payments(ledger), name)), ...details };
      state.payees.push(payee);
      state.ledger = ledger.snapshot();
      return { id: payee.id };
    });
  }

  /** Changes a supplier's bank details or limit. New bank details need two people until they have been paid. */
  async updatePayee(ownerKey: string, pin: unknown, payeeId: string, input: Partial<PayeeSettings>) {
    const details = await this.#payeeDetails(ownerKey, input, "");
    await this.#asOwner(ownerKey, pin, (state) => {
      const payee = state.payees.find((p) => p.id === payeeId);
      if (!payee) throw new LedgerError("not_found", "No such supplier");
      if (JSON.stringify(payee.bank) === JSON.stringify(details.bank)) {
        Object.assign(payee, { limit: details.limit, nameCheck: details.nameCheck });
        return;
      }
      Object.assign(payee, details);
      // Anyone who already said yes said it about the old account.
      for (const request of state.requests) {
        if (request.payeeId === payeeId && request.status === "waiting") request.approvals = [];
      }
    });
  }

  async #payeeDetails(ownerKey: string, input: Partial<PayeeSettings>, fallbackName: string) {
    await this.#loadAsOwner(ownerKey);
    const bank = {
      accountName: text(input.accountName || fallbackName, "Name on the bank account", 60),
      ...parseBankNumbers(input.sortCode, input.accountNumber),
    };
    return {
      bank,
      limit: input.limit ? limit(input.limit, "Limit for this supplier").toString() : null,
      nameCheck: this.#rail ? await this.#rail.checkName(bank) : ("not-checked" as const),
      bankChangedAt: this.#now().toISOString(),
    };
  }

  // ---- Second person -----------------------------------------------------

  /**
   * Invites the one other person who can approve. Their link can be replaced
   * until they join, but not after: an owner who could swap them out alone
   * could also approve everything alone.
   */
  async inviteApprover(ownerKey: string, pin: unknown, nameInput: unknown) {
    const name = text(nameInput, "Their name", 40);
    const secret = newSecret();
    const id = randomBytes(6).toString("hex");
    return this.#asOwner(ownerKey, pin, (state) => {
      if (state.approver?.pin) {
        throw new LedgerError("already_joined", `${state.approver.name} has already joined`);
      }
      state.approver = { id, name, keyHash: sha256(secret), pin: null };
      return { key: `${state.id}.${id}.${secret}` };
    });
  }

  /** The second person chooses their own PIN, once. The owner never sees it. */
  async joinAsApprover(key: string, pin: unknown) {
    const { state, by } = await this.#loadAsPerson(key);
    if (by === "owner") throw new LedgerError("unauthorized", "This is the owner's link");
    const savedPin = newPin(pin);
    await this.#change(state.id, (latest) => {
      if (latest.approver?.id !== by.id) throw new LedgerError("unauthorized", "This link is not valid");
      if (latest.approver.pin) throw new LedgerError("already_joined", "You have already chosen a PIN");
      latest.approver.pin = savedPin;
    });
  }

  async setTwoPeopleOver(ownerKey: string, pin: unknown, amount: unknown) {
    const value = amount === "0" ? 0n : limit(amount, "The amount");
    await this.#asOwner(ownerKey, pin, (state) => {
      if (state.approver?.pin && value > BigInt(state.twoPeopleOver ?? DEFAULT_TWO_PEOPLE_OVER)) {
        throw new LedgerError(
          "cannot_loosen",
          `Now that ${state.approver.name} has joined, this amount can only go down`,
        );
      }
      state.twoPeopleOver = value.toString();
    });
  }

  // ---- Deciding ----------------------------------------------------------

  /**
   * One person says yes. The payment goes out when enough different people
   * have. Every check and limit is looked at again, because it may have changed.
   */
  async approve(key: string, pin: unknown, requestId: string): Promise<{ status: RequestStatus }> {
    const result = await this.#asPerson(key, pin, async (state, person) => {
      const request = findRequest(state, requestId);
      if (request.status === "paid" || request.status === "sending") return { status: request.status };
      if (request.status !== "waiting") {
        throw new LedgerError("already_decided", `This request was already ${request.status}`);
      }
      const agent = findAgent(state, request.agentId);
      const payee = this.#checkLimits(state, agent, request.payeeId, BigInt(request.amount), request.id);
      const checks = runChecks(state, request);
      const stop = checks.find((c) => c.level === "stop");
      if (stop) throw new LedgerError("check_failed", stop.text);

      const approvals = (request.approvals ??= []);
      if (!approvals.some((a) => a.by === person.id)) {
        approvals.push({ by: person.id, name: person.name, at: this.#now().toISOString() });
      }
      if (approvals.length < peopleNeeded(checks)) return { status: request.status };

      const ledger = this.#ledger(state);
      const transfer = await new Payments(ledger).pay({
        fromAccountId: state.accountId,
        toAccountId: payee.accountId,
        amount: BigInt(request.amount),
        idempotencyKey: `request:${request.id}`,
        description: `Invoice ${request.invoice}`,
      });
      state.ledger = ledger.snapshot();
      request.status = "sending";
      request.decidedAt = transfer.createdAt;
      const bank = { ...payee.bank! };
      const receipt = {
        business: state.name,
        payee: payee.name,
        amount: money(request.amount),
        invoice: request.invoice,
        agent: { id: agent.id, name: agent.name, reason: request.reason },
        approvedBy:
          approvals.length > 1
            ? ("two-people" as const)
            : person.id === "owner"
              ? ("owner-pin" as const)
              : ("second-person-pin" as const),
        approvals: approvals.map(({ name, at }) => ({ name, at })),
        checks,
        paidTo: bank,
        limits: {
          onePayment: money(agent.paymentLimit),
          monthly: money(agent.monthlyLimit),
          paidThisMonth: money(this.#paidThisMonth(state, agent.id)),
          approvedPayees: state.payees.filter((p) => agent.payeeIds.includes(p.id)).map((p) => p.name),
        },
        askedAt: request.createdAt,
        paidAt: transfer.createdAt,
        transferId: transfer.id,
      };
      // Saved before Airwallex is called, so a crash can't lose track of a payout.
      request.payout = {
        bank,
        transferId: transfer.id,
        triedAt: this.#now().toISOString(),
        id: null,
        detail: "",
        receipt,
      };
      if (!this.#rail) this.#settle(state, request, null);
      return { status: request.status, send: this.#rail ? { state, request } : null };
    });
    if (!result.send) return { status: result.status };
    const { state, request } = result.send;
    return { status: await this.#tryPayout(state.id, request, (rail) => rail.send(orderFor(request))) };
  }

  /** Catches up on a payout: reads its status, or sends it if an earlier try got lost. */
  async checkPayout(key: string, requestId: string): Promise<{ status: RequestStatus }> {
    const { state } = await this.#loadAsPerson(key);
    return { status: await this.#followUp(state.id, findRequest(state, requestId)) };
  }

  async decline(key: string, requestId: string) {
    await this.#asPerson(key, null, (state) => {
      const request = findRequest(state, requestId);
      if (request.status === "declined") return;
      if (request.status !== "waiting") {
        throw new LedgerError("already_decided", `This request was already ${request.status}`);
      }
      request.status = "declined";
      request.decidedAt = this.#now().toISOString();
    });
  }

  /** Paid invoices in the layout Xero and QuickBooks accept for bank statement uploads. */
  async exportCsv(key: string): Promise<string> {
    const { state } = await this.#loadAsPerson(key);
    const rows = state.requests
      .filter((r) => r.status === "paid" && r.receipt)
      .map(({ receipt: r }) => [
        r!.paidAt.slice(0, 10).split("-").reverse().join("/"),
        `-${r!.amount}`,
        r!.payee,
        `Invoice ${r!.invoice}, x369 receipt ${r!.number}`,
        r!.invoice,
      ]);
    return [["Date", "Amount", "Payee", "Description", "Reference"], ...rows]
      .map((row, line) => row.map((cell, column) => csvCell(cell, line > 0 && column !== 1)).join(","))
      .join("\r\n");
  }

  // ---- Payouts -----------------------------------------------------------

  async #followUp(walletId: string, request: PaymentRequest): Promise<RequestStatus> {
    const payout = request.payout;
    if (request.status !== "sending" || !payout || !this.#rail) return request.status;
    if (payout.id) return this.#tryPayout(walletId, request, (rail) => rail.check(payout.id!));
    // Only one try at a time. The loser of this race sees the new triedAt and leaves it alone.
    const mine = await this.#change(walletId, (state) => {
      const latest = findRequest(state, request.id);
      const now = this.#now();
      if (!latest.payout || latest.payout.id || latest.status !== "sending") return false;
      if (now.getTime() - Date.parse(latest.payout.triedAt) < PAYOUT_TRY_MS) return false;
      latest.payout.triedAt = now.toISOString();
      return true;
    });
    if (!mine) return "sending";
    return this.#tryPayout(
      walletId,
      request,
      async (rail) => (await rail.find(request.id)) ?? rail.send(orderFor(request)),
    );
  }

  /** Runs one call to Airwallex and saves what it said. Not knowing leaves the payment as "sending". */
  async #tryPayout(
    walletId: string,
    request: PaymentRequest,
    call: (rail: PayoutRail) => Promise<Payout>,
  ): Promise<RequestStatus> {
    let payout: Payout | null = null;
    let problem = "Airwallex could not complete the payout";
    try {
      payout = await call(this.#rail!);
    } catch (error) {
      if (!(error instanceof PayoutRefused)) {
        console.error("Payout status unknown", error);
        return "sending";
      }
      problem = error.message;
    }
    return this.#change(walletId, async (state) => {
      const latest = findRequest(state, request.id);
      if (latest.status !== "sending" || !latest.payout) return latest.status;
      if (payout) Object.assign(latest.payout, { id: payout.id, detail: payout.detail });
      if (payout?.status === "sending") return latest.status;
      if (payout?.status === "paid") {
        this.#settle(state, latest, payout.id);
        return latest.status;
      }
      const ledger = this.#ledger(state);
      await ledger.reverse(latest.payout.transferId, `refund:${latest.id}`, `Refund for ${latest.invoice}`);
      state.ledger = ledger.snapshot();
      latest.status = "failed";
      latest.problem = problem;
      return latest.status;
    });
  }

  /** Marks a payment as paid and turns what was saved on approval into its receipt. */
  #settle(state: WalletState, request: PaymentRequest, payoutId: string | null): void {
    const { receipt, bank } = request.payout!;
    const issued = state.requests.filter((r) => r.receipt).length;
    request.status = "paid";
    request.receipt = {
      number: `R-${String(issued + 1).padStart(4, "0")}`,
      ...receipt,
      paidAt: this.#now().toISOString(),
      payout: payoutId ? { provider: "Airwallex sandbox", id: payoutId } : null,
    };
    const payee = state.payees.find((p) => p.id === request.payeeId);
    if (payee && JSON.stringify(payee.bank) === JSON.stringify(bank)) payee.bankChangedAt = null;
  }

  // ---- Agent -------------------------------------------------------------

  /** True for a real token, even if the agent is switched off, so its tools can say why. */
  async authenticateAgent(token: string): Promise<boolean> {
    return (await this.#loadAsAgent(token)) !== null;
  }

  async agentView(token: string) {
    const { state, agent } = await this.#requireAgent(token);
    const committed = this.#paidThisMonth(state, agent.id) + this.#waiting(state, agent.id);
    const left = BigInt(agent.monthlyLimit) - committed;
    return {
      business: state.name,
      agent: agent.name,
      currency: "GBP",
      testMoneyOnly: true,
      mostPerPayment: money(agent.paymentLimit),
      monthlyLimit: money(agent.monthlyLimit),
      leftThisMonth: money(left > 0n ? left : 0n),
      approvedPayees: state.payees.filter((p) => agent.payeeIds.includes(p.id)).map((p) => p.name),
      ownerApprovesEveryPayment: true,
    };
  }

  async requestPayment(
    token: string,
    input: {
      payee: string;
      amount: string;
      invoice: string;
      reason: string;
      sortCode?: string;
      accountNumber?: string;
    },
  ) {
    const amount = parseAmount(input.amount.trim(), GBP);
    if (amount <= 0n) throw new LedgerError("invalid_amount", "The amount must be more than zero");
    const invoice = text(input.invoice, "Invoice number", 60);
    const reason = text(input.reason, "Reason", 300);
    const bankGiven =
      input.sortCode || input.accountNumber
        ? parseBankNumbers(input.sortCode, input.accountNumber)
        : null;
    return this.#asAgent(token, (state, agent) => {
      const payee = state.payees.find(
        (p) => agent.payeeIds.includes(p.id) && sameText(p.name, input.payee),
      );
      if (!payee) {
        throw new LedgerError(
          "payee_not_approved",
          `${input.payee.slice(0, 60)} is not on your approved list. Only the owner can add a payee, in x369.`,
        );
      }
      // An agent that retries, or reads the same invoice twice, must not get it paid twice.
      const same = state.requests.find(
        (r) =>
          r.payeeId === payee.id &&
          sameText(r.invoice, invoice) &&
          (r.status === "waiting" || r.status === "sending" || r.status === "paid"),
      );
      if (same) {
        if (same.agentId === agent.id && same.status === "waiting" && BigInt(same.amount) === amount) {
          return requestView(state, same);
        }
        throw new LedgerError(
          "duplicate_invoice",
          `Invoice ${invoice} from ${payee.name} is already ${{ paid: "paid", sending: "being paid" }[same.status as string] ?? "waiting for the owner"}`,
        );
      }
      this.#checkLimits(state, agent, payee.id, amount, null);
      const waiting = state.requests.filter((r) => r.agentId === agent.id && r.status === "waiting");
      if (waiting.length >= MAX_WAITING || state.requests.length >= MAX_REQUESTS) {
        throw new LedgerError("too_many", "Too many requests. The owner needs to clear some first.");
      }
      const request: PaymentRequest = {
        id: randomUUID(),
        agentId: agent.id,
        payeeId: payee.id,
        amount: amount.toString(),
        invoice,
        reason,
        status: "waiting",
        createdAt: this.#now().toISOString(),
        decidedAt: null,
        bankGiven,
        approvals: [],
      };
      state.requests.push(request);
      agent.lastSeenAt = request.createdAt;
      return requestView(state, request);
    });
  }

  /** An agent sees its own requests only. */
  async agentRequests(token: string) {
    let { state, agent } = await this.#requireAgent(token);
    const sending = state.requests.filter((r) => r.agentId === agent.id && r.status === "sending");
    if (sending.length && this.#rail) {
      await Promise.all(sending.slice(0, 3).map((r) => this.#followUp(state.id, r)));
      ({ state, agent } = await this.#requireAgent(token));
    }
    return state.requests
      .filter((r) => r.agentId === agent.id)
      .slice(-20)
      .reverse()
      .map((r) => requestView(state, r));
  }

  // ---- Shared ------------------------------------------------------------

  #ledger(state: WalletState): Ledger {
    return Ledger.restore(state.ledger, { now: this.#now });
  }

  #checkLimits(
    state: WalletState,
    agent: Agent,
    payeeId: string,
    amount: bigint,
    ignoreRequestId: string | null,
  ): Payee {
    if (!agent.on) throw new LedgerError("agent_off", `${agent.name} is switched off`);
    const payee = state.payees.find((p) => p.id === payeeId);
    if (!payee || !agent.payeeIds.includes(payeeId)) {
      throw new LedgerError("payee_not_approved", "That payee is no longer approved for this agent");
    }
    if (amount > BigInt(agent.paymentLimit)) {
      throw new LedgerError(
        "over_payment_limit",
        `£${money(amount)} is over the £${money(agent.paymentLimit)} limit for one payment`,
      );
    }
    if (payee.limit && amount > BigInt(payee.limit)) {
      throw new LedgerError(
        "over_supplier_limit",
        `£${money(amount)} is over the £${money(payee.limit)} limit for ${payee.name}`,
      );
    }
    const committed =
      this.#paidThisMonth(state, agent.id) + this.#waiting(state, agent.id, ignoreRequestId);
    if (committed + amount > BigInt(agent.monthlyLimit)) {
      throw new LedgerError(
        "over_monthly_limit",
        `This would go over the £${money(agent.monthlyLimit)} monthly limit (£${money(committed)} already paid or waiting)`,
      );
    }
    return payee;
  }

  /** Calendar months in UTC. Counts payouts still on their way. */
  #paidThisMonth(state: WalletState, agentId: string): bigint {
    const month = this.#now().toISOString().slice(0, 7);
    return sum(
      state.requests.filter(
        (r) =>
          r.agentId === agentId &&
          (r.status === "paid" || r.status === "sending") &&
          r.decidedAt?.startsWith(month),
      ),
    );
  }

  #waiting(state: WalletState, agentId: string, ignoreId: string | null = null): bigint {
    return sum(
      state.requests.filter(
        (r) => r.agentId === agentId && r.status === "waiting" && r.id !== ignoreId,
      ),
    );
  }

  async #loadAsOwner(ownerKey: string): Promise<WalletState> {
    const [id = "", secret = "", extra] = ownerKey.split(".");
    const loaded = isWalletId(id) && extra === undefined ? await this.#store.load(id) : null;
    if (!loaded || !matches(secret, loaded.state.ownerKeyHash)) {
      throw new LedgerError("unauthorized", "This wallet link is not valid");
    }
    return loaded.state;
  }

  /** The owner, or the second person using their own link. */
  async #loadAsPerson(key: string): Promise<{ state: WalletState; by: "owner" | Approver }> {
    const [id = "", approverId = "", secret = "", extra] = key.split(".");
    if (!secret) return { state: await this.#loadAsOwner(key), by: "owner" };
    const loaded = isWalletId(id) && extra === undefined ? await this.#store.load(id) : null;
    const approver = loaded?.state.approver;
    if (!loaded || approver?.id !== approverId || !matches(secret, approver.keyHash)) {
      throw new LedgerError("unauthorized", "This link is not valid");
    }
    return { state: loaded.state, by: approver };
  }

  async #loadAsAgent(token: string): Promise<{ state: WalletState; agent: Agent } | null> {
    const [id = "", agentId = "", secret = "", extra] = token.split(".");
    const loaded = isWalletId(id) && extra === undefined ? await this.#store.load(id) : null;
    const agent = loaded?.state.agents.find((a) => a.id === agentId);
    if (!loaded || !agent || !matches(secret, agent.tokenHash)) return null;
    return { state: loaded.state, agent };
  }

  async #requireAgent(token: string) {
    const found = await this.#loadAsAgent(token);
    if (!found) throw new LedgerError("unauthorized", "This agent's connection is not valid");
    if (!found.agent.on) {
      throw new LedgerError("agent_off", "The owner has switched this agent off in x369");
    }
    return found;
  }

  /** Runs an owner's change. Pass null for the pin only when the change makes the wallet safer. */
  async #asOwner<T>(
    ownerKey: string,
    pin: unknown,
    change: (state: WalletState) => T | Promise<T>,
  ): Promise<T> {
    await this.#loadAsOwner(ownerKey);
    return this.#asPerson(ownerKey, pin, change);
  }

  /** The same for the owner or the second person, each with their own PIN. */
  async #asPerson<T>(
    key: string,
    pin: unknown,
    change: (state: WalletState, person: { id: string; name: string }) => T | Promise<T>,
  ): Promise<T> {
    const { state: seen, by } = await this.#loadAsPerson(key);
    const person = by === "owner" ? { id: "owner", name: "Owner" } : { id: by.id, name: by.name };
    const pinOf = (state: WalletState): Pin => {
      if (by === "owner") return state.pin;
      if (state.approver?.id !== by.id) throw new LedgerError("unauthorized", "This link is not valid");
      if (!state.approver.pin) throw new LedgerError("pin_needed", "Choose your PIN first");
      return state.approver.pin;
    };
    if (pin === null) {
      return this.#change(seen.id, (state) => {
        pinOf(state);
        return change(state, person);
      });
    }
    await this.#checkPin(seen.id, pin, pinOf);
    try {
      return await this.#change(seen.id, (state) => {
        clearPinFails(pinOf(state));
        return change(state, person);
      });
    } catch (error) {
      // The PIN was right even though the change was refused.
      await this.#change(seen.id, (state) => clearPinFails(pinOf(state)));
      throw error;
    }
  }

  async #asAgent<T>(token: string, change: (state: WalletState, agent: Agent) => T): Promise<T> {
    const { state, agent } = await this.#requireAgent(token);
    return this.#change(state.id, (latest) => {
      const current = findAgent(latest, agent.id);
      if (!current.on) {
        throw new LedgerError("agent_off", "The owner has switched this agent off in x369");
      }
      return change(latest, current);
    });
  }

  /**
   * Counts the attempt before looking at the PIN, so guesses sent at the same
   * time cannot get past the lock.
   */
  async #checkPin(walletId: string, given: unknown, pinOf: (state: WalletState) => Pin): Promise<void> {
    const saved = await this.#change(walletId, (state) => {
      const pin = pinOf(state);
      const now = this.#now().getTime();
      if (pin.lockedUntil > now) {
        throw new LedgerError("pin_locked", "Too many wrong PINs. Try again in 15 minutes.");
      }
      if (pin.fails >= PIN_TRIES) pin.fails = 0;
      pin.fails += 1;
      if (pin.fails >= PIN_TRIES) pin.lockedUntil = now + PIN_LOCK_MS;
      return { ...pin };
    });
    const hash = typeof given === "string" ? hashPin(given, saved.salt) : "";
    if (!safeEqual(hash, saved.hash)) throw new LedgerError("wrong_pin", "That PIN is not right");
  }

  /** Loads, changes and saves a wallet, starting again if someone else saved it in between. */
  async #change<T>(id: string, change: (state: WalletState) => T | Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const loaded = await this.#store.load(id);
      if (!loaded) throw new LedgerError("unauthorized", "No such wallet");
      const result = await change(loaded.state);
      try {
        await this.#store.save(loaded.state, loaded.version);
        return result;
      } catch (error) {
        if (!(error instanceof StoreConflict)) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 80 * (attempt + 1)));
    }
    throw new LedgerError("busy", "The wallet is busy. Try again.");
  }
}

function clearPinFails(pin: Pin): void {
  pin.fails = 0;
  pin.lockedUntil = 0;
}

function newPin(pin: unknown): Pin {
  if (typeof pin !== "string" || !/^\d{6}$/.test(pin)) {
    throw new LedgerError("invalid_pin", "Choose a PIN of 6 digits");
  }
  const salt = randomBytes(16).toString("hex");
  return { salt, hash: hashPin(pin, salt), fails: 0, lockedUntil: 0 };
}

const orderFor = (request: PaymentRequest) => ({
  requestId: request.id,
  amount: money(request.amount),
  payee: request.payout!.receipt.payee,
  bank: request.payout!.bank,
  reference: request.invoice,
});

/** A spreadsheet runs cells that start with these characters as formulas, and agents write some of the text. */
function csvCell(value: string, isText: boolean): string {
  const safe = isText && /^[=+\-@]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

function agentSettings(state: WalletState, input: Partial<AgentSettings>) {
  const monthly = limit(input.monthlyLimit, "Monthly limit");
  const payment = limit(input.paymentLimit, "Limit for one payment");
  if (payment > monthly) {
    throw new LedgerError("invalid_limit", "The limit for one payment can't be more than the monthly limit");
  }
  const payeeIds = Array.isArray(input.payeeIds) ? [...new Set(input.payeeIds)] : [];
  if (payeeIds.some((id) => !state.payees.some((p) => p.id === id))) {
    throw new LedgerError("payee_not_found", "One of those payees is not on your list");
  }
  return {
    name: text(input.name, "Agent name", 40),
    monthlyLimit: monthly.toString(),
    paymentLimit: payment.toString(),
    payeeIds,
  };
}

function limit(value: unknown, label: string): bigint {
  const amount = parseAmount(typeof value === "string" ? value.trim() : "", GBP);
  if (amount <= 0n || amount > 100_000_000n) {
    throw new LedgerError("invalid_limit", `${label} must be between £0.01 and £1,000,000`);
  }
  return amount;
}

function requestView(state: WalletState, request: PaymentRequest) {
  return {
    id: request.id,
    agent: state.agents.find((a) => a.id === request.agentId)?.name ?? "Unknown agent",
    payee: state.payees.find((p) => p.id === request.payeeId)?.name ?? "Unknown payee",
    amount: money(request.amount),
    invoice: request.invoice,
    reason: request.reason,
    status: request.status,
    createdAt: request.createdAt,
    decidedAt: request.decidedAt,
    receiptNumber: request.receipt?.number ?? null,
    problem: request.problem ?? null,
  };
}

async function openPayee(payments: Payments, name: string): Promise<Payee> {
  const id = randomBytes(6).toString("hex");
  const account = await payments.openUserAccount(`payee:${id}`, "GBP", name);
  return { id, name, accountId: account.id };
}

function findAgent(state: WalletState, id: string): Agent {
  const agent = state.agents.find((a) => a.id === id);
  if (!agent) throw new LedgerError("not_found", "No such agent");
  return agent;
}

function findRequest(state: WalletState, id: string): PaymentRequest {
  const request = state.requests.find((r) => r.id === id);
  if (!request) throw new LedgerError("not_found", "No such request");
  return request;
}

/** One line of plain text: control and direction-changing characters could disguise a request. */
function text(value: unknown, label: string, max: number): string {
  const clean = typeof value === "string" ? value.replace(/[\p{C}\s]+/gu, " ").trim() : "";
  if (!clean) throw new LedgerError("invalid_request", `${label} is required`);
  if (clean.length > max) throw new LedgerError("invalid_request", `${label} is too long`);
  return clean;
}

const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const sum = (requests: PaymentRequest[]) => requests.reduce((n, r) => n + BigInt(r.amount), 0n);
const money = (pence: string | bigint) => formatAmount(BigInt(pence), GBP);
const isWalletId = (id: string) => /^[0-9a-f]{24}$/.test(id);
const newSecret = () => randomBytes(24).toString("hex");
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const hashPin = (pin: string, salt: string) => scryptSync(pin, salt, 32).toString("hex");
const matches = (secret: string, hash: string) => safeEqual(sha256(secret), hash);

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
