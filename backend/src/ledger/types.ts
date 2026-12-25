import type { AssetCode } from "../assets.ts";

/**
 * "user" accounts hold a customer's money and can never go below zero.
 * "system" accounts belong to x369 (partner settlement, FX, fees, sandbox
 * funding) and may go negative, because they mirror money held elsewhere.
 */
export type AccountKind = "user" | "system";

export interface Account {
  id: string;
  kind: AccountKind;
  /** The customer or business that owns a user account; null for system accounts. */
  ownerId: string | null;
  asset: AssetCode;
  name: string;
  createdAt: string;
}

/** One side of a transfer: a signed amount in minor units on one account. */
export interface Posting {
  accountId: string;
  amount: bigint;
}

export interface Transfer {
  id: string;
  idempotencyKey: string;
  description: string;
  postings: readonly Posting[];
  /** Set when this transfer undoes an earlier one. */
  reverses: string | null;
  createdAt: string;
}

export interface Entry {
  transferId: string;
  accountId: string;
  amount: bigint;
  /** Account balance straight after this entry. */
  balanceAfter: bigint;
  createdAt: string;
}

export interface TransferRequest {
  idempotencyKey: string;
  description: string;
  postings: readonly Posting[];
}

/** A whole ledger as JSON. Amounts are strings because JSON has no bigint. */
export interface LedgerSnapshot {
  accounts: Account[];
  transfers: (Omit<Transfer, "postings"> & { postings: { accountId: string; amount: string }[] })[];
}
