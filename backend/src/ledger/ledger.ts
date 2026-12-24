import { randomUUID } from "node:crypto";
import { LedgerError, type AssetCode } from "../assets.ts";
import type {
  Account,
  AccountKind,
  Entry,
  LedgerSnapshot,
  Posting,
  Transfer,
  TransferRequest,
} from "./types.ts";

/**
 * A double-entry ledger. Every transfer is a set of postings whose amounts add
 * up to zero for each asset, so money is only ever moved, never created or
 * destroyed. Entries are append-only: a mistake is fixed with a reversing
 * transfer, never by editing history.
 *
 * This in-memory version is the reference implementation used by tests and the
 * sandbox. Each public method validates everything before it writes anything,
 * and never awaits between the checks and the writes, so a transfer is applied
 * whole or not at all. A Postgres store must give the same guarantee with one
 * database transaction per call (see db/migrations).
 */
export class Ledger {
  readonly #accounts = new Map<string, Account>();
  readonly #balances = new Map<string, bigint>();
  readonly #entries = new Map<string, Entry[]>();
  readonly #transfers = new Map<string, Transfer>();
  readonly #byIdempotencyKey = new Map<string, { transferId: string; fingerprint: string }>();
  readonly #reversedBy = new Map<string, string>();
  readonly #now: () => Date;

  constructor(options: { now?: () => Date } = {}) {
    this.#now = options.now ?? (() => new Date());
  }

  /** Rebuilds a ledger from snapshot(). Balances are replayed from the transfers, never trusted. */
  static restore(snapshot: LedgerSnapshot, options: { now?: () => Date } = {}): Ledger {
    const ledger = new Ledger(options);
    for (const account of snapshot.accounts) {
      ledger.#accounts.set(account.id, account);
      ledger.#balances.set(account.id, 0n);
      ledger.#entries.set(account.id, []);
    }
    for (const saved of snapshot.transfers) {
      const postings = saved.postings.map((p) => ({ accountId: p.accountId, amount: BigInt(p.amount) }));
      ledger.#apply(
        { idempotencyKey: saved.idempotencyKey, description: saved.description, postings },
        saved.reverses,
        { id: saved.id, createdAt: saved.createdAt },
      );
    }
    return ledger;
  }

  /** Everything needed to rebuild this ledger, as plain JSON. */
  snapshot(): LedgerSnapshot {
    return {
      accounts: [...this.#accounts.values()],
      transfers: [...this.#transfers.values()].map((t) => ({
        ...t,
        postings: t.postings.map((p) => ({ accountId: p.accountId, amount: p.amount.toString() })),
      })),
    };
  }

  async openAccount(input: {
    kind: AccountKind;
    ownerId: string | null;
    asset: AssetCode;
    name: string;
  }): Promise<Account> {
    if (input.kind === "user" && !input.ownerId) {
      throw new LedgerError("invalid_account", "A user account needs an owner");
    }
    const account: Account = {
      id: randomUUID(),
      kind: input.kind,
      ownerId: input.ownerId,
      asset: input.asset,
      name: input.name,
      createdAt: this.#now().toISOString(),
    };
    this.#accounts.set(account.id, account);
    this.#balances.set(account.id, 0n);
    this.#entries.set(account.id, []);
    return account;
  }

  async getAccount(id: string): Promise<Account> {
    const account = this.#accounts.get(id);
    if (!account) throw new LedgerError("account_not_found", `No account ${id}`);
    return account;
  }

  async balance(accountId: string): Promise<bigint> {
    await this.getAccount(accountId);
    return this.#balances.get(accountId) ?? 0n;
  }

  async entries(accountId: string): Promise<readonly Entry[]> {
    await this.getAccount(accountId);
    return [...(this.#entries.get(accountId) ?? [])];
  }

  async getTransfer(id: string): Promise<Transfer> {
    const transfer = this.#transfers.get(id);
    if (!transfer) throw new LedgerError("transfer_not_found", `No transfer ${id}`);
    return transfer;
  }

  /**
   * Applies a transfer. Repeating a call with the same idempotency key and the
   * same postings returns the original transfer instead of moving money twice;
   * the same key with different postings is refused.
   */
  async transfer(request: TransferRequest): Promise<Transfer> {
    return this.#apply(request, null);
  }

  /** Undoes a transfer by posting the opposite amounts. A transfer can be reversed once. */
  async reverse(transferId: string, idempotencyKey: string, description?: string): Promise<Transfer> {
    const original = await this.getTransfer(transferId);
    if (original.reverses) {
      throw new LedgerError("not_reversible", "A reversal cannot itself be reversed");
    }
    const previous = this.#reversedBy.get(transferId);
    const replay = this.#byIdempotencyKey.get(idempotencyKey);
    if (previous && replay?.transferId !== previous) {
      throw new LedgerError("already_reversed", `Transfer ${transferId} was reversed by ${previous}`);
    }
    return this.#apply(
      {
        idempotencyKey,
        description: description ?? `Reversal of ${transferId}`,
        postings: original.postings.map((p) => ({ accountId: p.accountId, amount: -p.amount })),
      },
      transferId,
    );
  }

  #apply(
    request: TransferRequest,
    reverses: string | null,
    saved?: { id: string; createdAt: string },
  ): Transfer {
    const key = request.idempotencyKey.trim();
    if (!key) throw new LedgerError("missing_idempotency_key", "An idempotency key is required");

    const fingerprint = fingerprintOf(request.postings, reverses);
    const replay = this.#byIdempotencyKey.get(key);
    if (replay) {
      if (replay.fingerprint !== fingerprint) {
        throw new LedgerError(
          "idempotency_conflict",
          "This idempotency key was already used for a different transfer",
        );
      }
      return this.#transfers.get(replay.transferId)!;
    }

    // Validate everything before writing anything.
    const merged = mergePostings(request.postings);
    if (merged.length < 2) {
      throw new LedgerError("invalid_transfer", "A transfer needs at least two accounts");
    }
    const totals = new Map<AssetCode, bigint>();
    const newBalances = new Map<string, bigint>();
    for (const posting of merged) {
      const account = this.#accounts.get(posting.accountId);
      if (!account) throw new LedgerError("account_not_found", `No account ${posting.accountId}`);
      totals.set(account.asset, (totals.get(account.asset) ?? 0n) + posting.amount);
      const after = (this.#balances.get(account.id) ?? 0n) + posting.amount;
      if (account.kind === "user" && after < 0n) {
        throw new LedgerError("insufficient_funds", `Account ${account.id} has insufficient funds`);
      }
      newBalances.set(account.id, after);
    }
    for (const [asset, total] of totals) {
      if (total !== 0n) {
        throw new LedgerError("unbalanced_transfer", `${asset} postings add up to ${total}, not 0`);
      }
    }

    // Write.
    const createdAt = saved?.createdAt ?? this.#now().toISOString();
    const transfer: Transfer = Object.freeze({
      id: saved?.id ?? randomUUID(),
      idempotencyKey: key,
      description: request.description,
      postings: Object.freeze(merged.map((p) => Object.freeze({ ...p }))),
      reverses,
      createdAt,
    });
    this.#transfers.set(transfer.id, transfer);
    this.#byIdempotencyKey.set(key, { transferId: transfer.id, fingerprint });
    if (reverses) this.#reversedBy.set(reverses, transfer.id);
    for (const posting of merged) {
      const balanceAfter = newBalances.get(posting.accountId)!;
      this.#balances.set(posting.accountId, balanceAfter);
      this.#entries.get(posting.accountId)!.push({
        transferId: transfer.id,
        accountId: posting.accountId,
        amount: posting.amount,
        balanceAfter,
        createdAt,
      });
    }
    return transfer;
  }

  /** Sum of every balance per asset. Always zero in a healthy ledger. */
  async trialBalance(): Promise<Map<AssetCode, bigint>> {
    const totals = new Map<AssetCode, bigint>();
    for (const account of this.#accounts.values()) {
      const balance = this.#balances.get(account.id) ?? 0n;
      totals.set(account.asset, (totals.get(account.asset) ?? 0n) + balance);
    }
    return totals;
  }
}

/** Combines postings to the same account and drops zero amounts, in first-seen order. */
function mergePostings(postings: readonly Posting[]): Posting[] {
  const order: string[] = [];
  const sums = new Map<string, bigint>();
  for (const posting of postings) {
    if (typeof posting.amount !== "bigint") {
      throw new LedgerError("invalid_amount", "Amounts must be integers in minor units");
    }
    if (!sums.has(posting.accountId)) order.push(posting.accountId);
    sums.set(posting.accountId, (sums.get(posting.accountId) ?? 0n) + posting.amount);
  }
  return order
    .map((accountId) => ({ accountId, amount: sums.get(accountId)! }))
    .filter((p) => p.amount !== 0n);
}

function fingerprintOf(postings: readonly Posting[], reverses: string | null): string {
  const parts = postings.map((p) => `${p.accountId}:${String(p.amount)}`).sort();
  return `${reverses ?? ""}|${parts.join(",")}`;
}
