import { ASSETS, LedgerError, formatAmount, parseAmount } from "../assets.ts";
import type { Ledger } from "../ledger/ledger.ts";
import type { Account, Transfer } from "../ledger/types.ts";
import type { BlockradarClient, BlockradarEvent } from "./blockradar.ts";

export interface UsdcWithdrawal {
  id: string;
  accountId: string;
  toAddress: string;
  amount: string;
  /** PENDING until Blockradar reports the on-chain result; FAILED ones are refunded. */
  status: string;
  transferId: string;
  blockradarId: string | null;
  hash: string | null;
  createdAt: string;
}

export interface DepositAddress {
  address: string;
  chain: string;
}

/**
 * USDC on a Blockradar testnet wallet, behind the x369 ledger.
 *
 * The ledger stays the source of truth. Each USDC user account gets its own
 * Blockradar deposit address. A confirmed deposit webhook moves the amount
 * from the "Blockradar USDC" system account to the user; a withdrawal moves it
 * back and asks Blockradar to send it on-chain from the master wallet. Payments
 * between x369 users are plain ledger transfers and never touch the chain.
 *
 * The system account's balance is minus the USDC x369 holds at Blockradar for
 * its users. State is in memory, like the rest of the sandbox.
 */
export class UsdcRail {
  readonly #ledger: Ledger;
  readonly #client: BlockradarClient;
  readonly #now: () => Date;
  #custody: Promise<Account> | null = null;
  readonly #addressByAccount = new Map<string, { id: string; address: string }>();
  readonly #accountByAddressId = new Map<string, string>();
  readonly #withdrawals = new Map<string, UsdcWithdrawal>();
  readonly #withdrawalByKey = new Map<string, Promise<UsdcWithdrawal>>();

  constructor(ledger: Ledger, client: BlockradarClient, options: { now?: () => Date } = {}) {
    this.#ledger = ledger;
    this.#client = client;
    this.#now = options.now ?? (() => new Date());
  }

  get chain(): string {
    return this.#client.config.chain;
  }

  /** Gives a USDC user account its Blockradar deposit address (once). */
  async attachDepositAddress(account: Account): Promise<DepositAddress> {
    if (account.asset !== "USDC" || account.kind !== "user") {
      throw new LedgerError("invalid_account", "Only USDC user accounts get a deposit address");
    }
    let entry = this.#addressByAccount.get(account.id);
    if (!entry) {
      entry = await this.#client.createAddress(`x369 ${account.id}`, {
        x369AccountId: account.id,
        x369OwnerId: account.ownerId ?? "",
      });
      this.#addressByAccount.set(account.id, entry);
      this.#accountByAddressId.set(entry.id, account.id);
    }
    return { address: entry.address, chain: this.chain };
  }

  depositAddress(accountId: string): DepositAddress | null {
    const entry = this.#addressByAccount.get(accountId);
    return entry ? { address: entry.address, chain: this.chain } : null;
  }

  /**
   * Sends USDC from a user's account to an outside address. Repeating a call
   * with the same idempotency key returns the first withdrawal.
   */
  withdraw(input: {
    accountId: string;
    toAddress: string;
    amount: bigint;
    idempotencyKey: string;
  }): Promise<UsdcWithdrawal> {
    let pending = this.#withdrawalByKey.get(input.idempotencyKey);
    if (!pending) {
      pending = this.#startWithdrawal(input);
      this.#withdrawalByKey.set(input.idempotencyKey, pending);
      // A refused request may be retried with the same key.
      pending.catch(() => this.#withdrawalByKey.delete(input.idempotencyKey));
    }
    return pending;
  }

  getWithdrawal(id: string): UsdcWithdrawal {
    const withdrawal = this.#withdrawals.get(id);
    if (!withdrawal) throw new LedgerError("not_found", `No withdrawal ${id}`);
    return withdrawal;
  }

  /** Applies a verified Blockradar webhook. Safe to receive the same event twice. */
  async handleEvent(event: BlockradarEvent): Promise<string> {
    const data = event.data;
    if (!data || typeof data.id !== "string") return "ignored";
    // Sandbox: never let a mainnet event move ledger money.
    if (data.network && data.network !== "testnet") return "ignored_mainnet";

    if (event.event === "deposit.success") {
      if (data.confirmed === false) return "ignored_unconfirmed";
      if (data.asset?.symbol && data.asset.symbol !== "USDC") return "ignored_asset";
      const accountId = data.address?.id ? this.#accountByAddressId.get(data.address.id) : undefined;
      if (!accountId) return "ignored_unknown_address";
      const amount = parseAmount(normaliseDecimal(String(data.amount ?? "")), ASSETS.USDC);
      if (amount <= 0n) return "ignored_zero";
      const custody = await this.#custodyAccount();
      await this.#ledger.transfer({
        idempotencyKey: `blockradar:deposit:${data.id}`,
        description: "USDC deposit",
        postings: [
          { accountId: custody.id, amount: -amount },
          { accountId, amount },
        ],
      });
      return "credited";
    }

    if (event.event.startsWith("withdraw.")) {
      const withdrawal = this.#findWithdrawal(data.reference, data.id);
      if (!withdrawal) return "ignored_unknown_withdrawal";
      if (event.event === "withdraw.success") {
        withdrawal.status = "SUCCESS";
        withdrawal.hash = data.hash ?? withdrawal.hash;
        return "withdrawal_confirmed";
      }
      if (event.event === "withdraw.failed" || event.event === "withdraw.cancelled") {
        await this.#refund(withdrawal);
        return "withdrawal_refunded";
      }
    }
    return "ignored";
  }

  async #startWithdrawal(input: {
    accountId: string;
    toAddress: string;
    amount: bigint;
    idempotencyKey: string;
  }): Promise<UsdcWithdrawal> {
    const account = await this.#ledger.getAccount(input.accountId);
    if (account.kind !== "user" || account.asset !== "USDC") {
      throw new LedgerError("invalid_account", "Withdrawals are from USDC user accounts");
    }
    const toAddress = input.toAddress.trim();
    if (!/^[A-Za-z0-9]{20,128}$/.test(toAddress)) {
      throw new LedgerError("invalid_address", "Enter a valid wallet address");
    }
    if (input.amount <= 0n) throw new LedgerError("invalid_amount", "Withdrawal must be positive");

    const custody = await this.#custodyAccount();
    const transfer: Transfer = await this.#ledger.transfer({
      idempotencyKey: `usdc-withdraw:${input.idempotencyKey}`,
      description: `USDC withdrawal to ${toAddress}`,
      postings: [
        { accountId: account.id, amount: -input.amount },
        { accountId: custody.id, amount: input.amount },
      ],
    });
    const withdrawal: UsdcWithdrawal = {
      id: transfer.id,
      accountId: account.id,
      toAddress,
      amount: formatAmount(input.amount, ASSETS.USDC),
      status: "PENDING",
      transferId: transfer.id,
      blockradarId: null,
      hash: null,
      createdAt: this.#now().toISOString(),
    };
    this.#withdrawals.set(withdrawal.id, withdrawal);

    try {
      const sent = await this.#client.withdrawUsdc({
        address: toAddress,
        amount: withdrawal.amount,
        reference: withdrawal.id,
        metadata: { x369AccountId: account.id, x369WithdrawalId: withdrawal.id },
      });
      withdrawal.blockradarId = sent.id;
      withdrawal.hash = sent.hash;
      if (sent.status === "FAILED" || sent.status === "CANCELLED") await this.#refund(withdrawal);
      else if (sent.status === "SUCCESS") withdrawal.status = "SUCCESS";
    } catch (error) {
      await this.#refund(withdrawal);
      throw error;
    }
    return withdrawal;
  }

  async #refund(withdrawal: UsdcWithdrawal): Promise<void> {
    if (withdrawal.status === "FAILED") return;
    withdrawal.status = "FAILED";
    await this.#ledger.reverse(
      withdrawal.transferId,
      `usdc-withdraw-refund:${withdrawal.id}`,
      "USDC withdrawal refunded",
    );
  }

  #findWithdrawal(reference: string | null | undefined, blockradarId: string): UsdcWithdrawal | undefined {
    if (reference) {
      const byReference = this.#withdrawals.get(reference);
      if (byReference) return byReference;
    }
    for (const withdrawal of this.#withdrawals.values()) {
      if (withdrawal.blockradarId === blockradarId) return withdrawal;
    }
    return undefined;
  }

  #custodyAccount(): Promise<Account> {
    this.#custody ??= this.#ledger.openAccount({
      kind: "system",
      ownerId: null,
      asset: "USDC",
      name: `Blockradar USDC (${this.chain})`,
    });
    return this.#custody;
  }
}

/** Blockradar sends amounts like "10.0" or "10"; trims trailing zeros past USDC's 6 decimals. */
function normaliseDecimal(text: string): string {
  const match = /^(\d+)(?:\.(\d*?)0*)?$/.exec(text.trim());
  if (!match) return text;
  return match[2] ? `${match[1]}.${match[2]}` : (match[1] ?? text);
}
