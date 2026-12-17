import { LedgerError, requireEnabledAsset, type AssetCode } from "./assets.ts";
import type { Ledger } from "./ledger/ledger.ts";
import type { Account, Transfer } from "./ledger/types.ts";

/**
 * Payment operations built on the ledger. For the sandbox milestone this
 * covers funding a test account and paying another user in the same asset.
 * FX between GBP and USD, fees and partner pay-outs come next.
 */
export class Payments {
  readonly #ledger: Ledger;
  readonly #sandboxFunding = new Map<AssetCode, Promise<Account>>();

  constructor(ledger: Ledger) {
    this.#ledger = ledger;
  }

  async openUserAccount(ownerId: string, asset: unknown, name?: string): Promise<Account> {
    const enabled = requireEnabledAsset(asset);
    if (!ownerId.trim()) throw new LedgerError("invalid_account", "ownerId is required");
    return this.#ledger.openAccount({
      kind: "user",
      ownerId,
      asset: enabled.code,
      name: name?.trim() || `${enabled.code} account`,
    });
  }

  /** Adds test money to an account from a sandbox funding account. Sandbox only. */
  async sandboxDeposit(accountId: string, amount: bigint, idempotencyKey: string): Promise<Transfer> {
    if (amount <= 0n) throw new LedgerError("invalid_amount", "Deposit must be positive");
    const account = await this.#ledger.getAccount(accountId);
    if (account.kind !== "user") {
      throw new LedgerError("invalid_account", "Deposits go to user accounts only");
    }
    const funding = await this.#fundingAccount(account.asset);
    return this.#ledger.transfer({
      idempotencyKey,
      description: "Sandbox deposit",
      postings: [
        { accountId: funding.id, amount: -amount },
        { accountId: account.id, amount },
      ],
    });
  }

  /** Moves money from one user's account to another's, in the same asset. */
  async pay(input: {
    fromAccountId: string;
    toAccountId: string;
    amount: bigint;
    idempotencyKey: string;
    description?: string;
  }): Promise<Transfer> {
    if (input.amount <= 0n) throw new LedgerError("invalid_amount", "Payment must be positive");
    if (input.fromAccountId === input.toAccountId) {
      throw new LedgerError("invalid_payment", "Cannot pay the same account");
    }
    const from = await this.#ledger.getAccount(input.fromAccountId);
    const to = await this.#ledger.getAccount(input.toAccountId);
    if (from.kind !== "user" || to.kind !== "user") {
      throw new LedgerError("invalid_payment", "Payments are between user accounts");
    }
    if (from.asset !== to.asset) {
      throw new LedgerError("asset_mismatch", "Currency conversion is not supported yet");
    }
    return this.#ledger.transfer({
      idempotencyKey: input.idempotencyKey,
      description: input.description?.trim() || "Payment",
      postings: [
        { accountId: from.id, amount: -input.amount },
        { accountId: to.id, amount: input.amount },
      ],
    });
  }

  #fundingAccount(asset: AssetCode): Promise<Account> {
    // Cache the promise, not the account, so two deposits arriving together
    // share one funding account.
    let account = this.#sandboxFunding.get(asset);
    if (!account) {
      account = this.#ledger.openAccount({
        kind: "system",
        ownerId: null,
        asset,
        name: `Sandbox funding ${asset}`,
      });
      this.#sandboxFunding.set(asset, account);
    }
    return account;
  }
}
