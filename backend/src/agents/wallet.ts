import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { ASSETS, LedgerError, formatAmount, parseAmount } from "../assets.ts";
import { Ledger } from "../ledger/ledger.ts";
import type { LedgerSnapshot } from "../ledger/types.ts";
import { Payments } from "../payments.ts";
import { StoreConflict, type WalletStore } from "./store.ts";

// A business wallet that AI agents can ask to pay from. Test money only.
//
// The rule everything here protects: an agent can only ASK. Paying, raising a
// limit, adding a payee and switching an agent back on all need the owner's
// PIN, which no agent is ever given. Actions that only make things safer
// (declining, switching an agent off) need just the owner's link.

const GBP = ASSETS.GBP;
const OPENING_BALANCE = "5000.00";
const SAMPLE_PAYEES = ["Northside Print", "Harbour Coffee Supplies", "Bright Web Studio"];
const MAX_AGENTS = 10;
const MAX_PAYEES = 50;
const MAX_WAITING = 20;
const MAX_REQUESTS = 500;
const PIN_TRIES = 5;
const PIN_LOCK_MS = 15 * 60 * 1000;

export type RequestStatus = "waiting" | "paid" | "declined" | "cancelled";

interface Payee {
  id: string;
  name: string;
  accountId: string;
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

interface PaymentRequest {
  id: string;
  agentId: string;
  payeeId: string;
  amount: string;
  invoice: string;
  reason: string;
  status: RequestStatus;
  createdAt: string;
  decidedAt: string | null;
  /** Set once, when paid. Payments made before receipts existed have none. */
  receipt?: Receipt;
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
  approvedBy: "owner-pin";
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
  pin: { salt: string; hash: string; fails: number; lockedUntil: number };
  accountId: string;
  ledger: LedgerSnapshot;
  payees: Payee[];
  agents: Agent[];
  requests: PaymentRequest[];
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

export class Wallets {
  readonly #store: WalletStore;
  readonly #now: () => Date;

  constructor(store: WalletStore, options: { now?: () => Date } = {}) {
    this.#store = store;
    this.#now = options.now ?? (() => new Date());
  }

  // ---- Owner -------------------------------------------------------------

  /** Opens a wallet with test money and three made-up suppliers. */
  async create(nameInput: unknown, pin: unknown): Promise<{ ownerKey: string }> {
    const name = text(nameInput, "Business name", 60);
    if (typeof pin !== "string" || !/^\d{6}$/.test(pin)) {
      throw new LedgerError("invalid_pin", "Choose a PIN of 6 digits");
    }
    const id = randomBytes(12).toString("hex");
    const secret = newSecret();
    const ledger = new Ledger({ now: this.#now });
    const payments = new Payments(ledger);
    const account = await payments.openUserAccount(`wallet:${id}`, "GBP", name);
    await payments.sandboxDeposit(account.id, parseAmount(OPENING_BALANCE, GBP), "opening-balance");
    const payees: Payee[] = [];
    for (const payee of SAMPLE_PAYEES) payees.push(await openPayee(payments, payee));
    const salt = randomBytes(16).toString("hex");
    await this.#store.save(
      {
        id,
        name,
        ownerKeyHash: sha256(secret),
        pin: { salt, hash: hashPin(pin, salt), fails: 0, lockedUntil: 0 },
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

  /** Everything the owner's page shows. Never includes a secret. */
  async overview(ownerKey: string) {
    const state = await this.#loadAsOwner(ownerKey);
    const balance = await this.#ledger(state).balance(state.accountId);
    return {
      name: state.name,
      balance: money(balance),
      payees: state.payees.map(({ id, name }) => ({ id, name })),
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
        .map((r) => ({ ...requestView(state, r), receipt: r.receipt ?? null }))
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

  async addPayee(ownerKey: string, pin: unknown, nameInput: unknown) {
    return this.#asOwner(ownerKey, pin, async (state) => {
      const name = text(nameInput, "Payee name", 60);
      if (state.payees.length >= MAX_PAYEES) {
        throw new LedgerError("too_many", `A wallet can have ${MAX_PAYEES} payees`);
      }
      if (state.payees.some((p) => sameText(p.name, name))) {
        throw new LedgerError("duplicate", `${name} is already on your list`);
      }
      const ledger = this.#ledger(state);
      const payee = await openPayee(new Payments(ledger), name);
      state.payees.push(payee);
      state.ledger = ledger.snapshot();
      return { id: payee.id };
    });
  }

  /** Pays a waiting request. Every limit is checked again, because it may have changed since. */
  async approve(ownerKey: string, pin: unknown, requestId: string) {
    await this.#asOwner(ownerKey, pin, async (state) => {
      const request = findRequest(state, requestId);
      if (request.status === "paid") return;
      if (request.status !== "waiting") {
        throw new LedgerError("already_decided", `This request was already ${request.status}`);
      }
      const agent = findAgent(state, request.agentId);
      const payee = this.#checkLimits(state, agent, request.payeeId, BigInt(request.amount), request.id);
      const ledger = this.#ledger(state);
      const transfer = await new Payments(ledger).pay({
        fromAccountId: state.accountId,
        toAccountId: payee.accountId,
        amount: BigInt(request.amount),
        idempotencyKey: `request:${request.id}`,
        description: `Invoice ${request.invoice}`,
      });
      state.ledger = ledger.snapshot();
      request.status = "paid";
      request.decidedAt = transfer.createdAt;
      const issued = state.requests.filter((r) => r.receipt).length;
      request.receipt = {
        number: `R-${String(issued + 1).padStart(4, "0")}`,
        business: state.name,
        payee: payee.name,
        amount: money(request.amount),
        invoice: request.invoice,
        agent: { id: agent.id, name: agent.name, reason: request.reason },
        approvedBy: "owner-pin",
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
    });
  }

  async decline(ownerKey: string, requestId: string) {
    await this.#asOwner(ownerKey, null, (state) => {
      const request = findRequest(state, requestId);
      if (request.status === "declined") return;
      if (request.status !== "waiting") {
        throw new LedgerError("already_decided", `This request was already ${request.status}`);
      }
      request.status = "declined";
      request.decidedAt = this.#now().toISOString();
    });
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
    input: { payee: string; amount: string; invoice: string; reason: string },
  ) {
    const amount = parseAmount(input.amount.trim(), GBP);
    if (amount <= 0n) throw new LedgerError("invalid_amount", "The amount must be more than zero");
    const invoice = text(input.invoice, "Invoice number", 60);
    const reason = text(input.reason, "Reason", 300);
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
          (r.status === "waiting" || r.status === "paid"),
      );
      if (same) {
        if (same.agentId === agent.id && same.status === "waiting" && BigInt(same.amount) === amount) {
          return requestView(state, same);
        }
        throw new LedgerError(
          "duplicate_invoice",
          `Invoice ${invoice} from ${payee.name} is already ${same.status === "paid" ? "paid" : "waiting for the owner"}`,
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
      };
      state.requests.push(request);
      agent.lastSeenAt = request.createdAt;
      return requestView(state, request);
    });
  }

  /** An agent sees its own requests only. */
  async agentRequests(token: string) {
    const { state, agent } = await this.#requireAgent(token);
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

  /** Calendar months in UTC. */
  #paidThisMonth(state: WalletState, agentId: string): bigint {
    const month = this.#now().toISOString().slice(0, 7);
    return sum(
      state.requests.filter(
        (r) => r.agentId === agentId && r.status === "paid" && r.decidedAt?.startsWith(month),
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
    const id = ownerKey.split(".")[0]!;
    if (pin === null) return this.#change(id, change);
    await this.#checkPin(id, pin);
    try {
      return await this.#change(id, (state) => {
        clearPinFails(state);
        return change(state);
      });
    } catch (error) {
      // The PIN was right even though the change was refused.
      await this.#change(id, clearPinFails);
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
  async #checkPin(walletId: string, pin: unknown): Promise<void> {
    const saved = await this.#change(walletId, (state) => {
      const now = this.#now().getTime();
      if (state.pin.lockedUntil > now) {
        throw new LedgerError("pin_locked", "Too many wrong PINs. Try again in 15 minutes.");
      }
      if (state.pin.fails >= PIN_TRIES) state.pin.fails = 0;
      state.pin.fails += 1;
      if (state.pin.fails >= PIN_TRIES) state.pin.lockedUntil = now + PIN_LOCK_MS;
      return { ...state.pin };
    });
    const given = typeof pin === "string" ? hashPin(pin, saved.salt) : "";
    if (!safeEqual(given, saved.hash)) throw new LedgerError("wrong_pin", "That PIN is not right");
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

function clearPinFails(state: WalletState): void {
  state.pin.fails = 0;
  state.pin.lockedUntil = 0;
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
