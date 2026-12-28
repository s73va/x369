import { ASSETS, LedgerError, formatAmount } from "../assets.ts";
import type { NameCheck } from "./airwallex.ts";
import type { Payee, PaymentRequest, WalletState } from "./wallet.ts";

export interface BankDetails {
  accountName: string;
  /** Six digits. */
  sortCode: string;
  /** Eight digits. */
  accountNumber: string;
}

/**
 * ok: nothing to do. look: worth a glance. two: needs two different people.
 * stop: can't be paid until it is sorted out.
 */
export type CheckLevel = "ok" | "look" | "two" | "stop";

export interface Check {
  level: CheckLevel;
  text: string;
}

export const DEFAULT_TWO_PEOPLE_OVER = "50000";
const SAME_AMOUNT_DAYS = 45;

/**
 * Everything x369 looks at before a payment. Worked out fresh each time, from
 * what is saved now, so a change after the agent asked is always picked up.
 */
export function runChecks(state: WalletState, request: PaymentRequest): Check[] {
  const payee = state.payees.find((p) => p.id === request.payeeId);
  if (!payee) return [{ level: "stop", text: "This supplier is no longer on your list" }];
  return [
    supplierCheck(state, payee),
    bankCheck(payee, request),
    ...nameCheck(payee),
    ...repeatCheck(state, request),
    amountCheck(state, request),
  ];
}

function supplierCheck(state: WalletState, payee: Payee): Check {
  const times = state.requests.filter((r) => r.payeeId === payee.id && r.status === "paid").length;
  if (times) return { level: "ok", text: `Paid ${times === 1 ? "once" : `${times} times`} before` };
  // Sample suppliers start out trusted, so the demo has something to compare with.
  return payee.sample
    ? { level: "ok", text: "On your supplier list" }
    : { level: "two", text: "First payment to this supplier" };
}

function bankCheck(payee: Payee, request: PaymentRequest): Check {
  if (!payee.bank) return { level: "stop", text: "No bank details saved for this supplier" };
  const given = request.bankGiven;
  if (given && (given.sortCode !== payee.bank.sortCode || given.accountNumber !== payee.bank.accountNumber)) {
    return {
      level: "stop",
      text: `The bank details on the invoice (${bankText(given)}) are not the ones you saved (${bankText(payee.bank)}). Ring the supplier on a number you already have.`,
    };
  }
  if (payee.bankChangedAt) {
    return { level: "two", text: "Bank details were changed and have not been paid since" };
  }
  return given
    ? { level: "ok", text: "Bank details on the invoice match the ones you saved" }
    : { level: "look", text: "The agent did not pass on the invoice's bank details, so compare them yourself" };
}

function nameCheck(payee: Payee): Check[] {
  const results: Record<NameCheck, Check> = {
    match: { level: "ok", text: "The bank account is in this name" },
    close: { level: "two", text: "The name on the bank account is close, but not the same" },
    different: { level: "two", text: "The bank account is in a different name" },
    "no-account": { level: "two", text: "The name check could not find this bank account" },
    "not-checked": { level: "look", text: "The name on the bank account has not been checked" },
  };
  return payee.bank ? [results[payee.nameCheck ?? "not-checked"]] : [];
}

function repeatCheck(state: WalletState, request: PaymentRequest): Check[] {
  const like = state.requests.find(
    (r) =>
      r.id !== request.id &&
      r.payeeId === request.payeeId &&
      r.amount === request.amount &&
      ["waiting", "sending", "paid"].includes(r.status) &&
      Math.abs(Date.parse(r.createdAt) - Date.parse(request.createdAt)) < SAME_AMOUNT_DAYS * 86_400_000,
  );
  return like
    ? [{ level: "look", text: `Same amount as invoice ${like.invoice}, so check it is not the same bill` }]
    : [];
}

function amountCheck(state: WalletState, request: PaymentRequest): Check {
  const over = BigInt(state.twoPeopleOver ?? DEFAULT_TWO_PEOPLE_OVER);
  return BigInt(request.amount) > over
    ? { level: "two", text: `Over £${formatAmount(over, ASSETS.GBP)}` }
    : { level: "ok", text: "Inside the agent's and supplier's limits" };
}

export const peopleNeeded = (checks: Check[]) => (checks.some((c) => c.level === "two") ? 2 : 1);

const bankText = (bank: { sortCode: string; accountNumber: string }) =>
  `${bank.sortCode.replace(/(\d\d)(?=\d)/g, "$1-")}, ${bank.accountNumber}`;

/** Accepts the usual ways of writing a sort code and account number. */
export function parseBankNumbers(sortCode: unknown, accountNumber: unknown) {
  const digits = (value: unknown) => (typeof value === "string" ? value.replace(/[\s-]/g, "") : "");
  const numbers = { sortCode: digits(sortCode), accountNumber: digits(accountNumber) };
  if (!/^\d{6}$/.test(numbers.sortCode)) {
    throw new LedgerError("invalid_bank", "A sort code has 6 digits, such as 20-29-59");
  }
  if (!/^\d{8}$/.test(numbers.accountNumber)) {
    throw new LedgerError("invalid_bank", "An account number has 8 digits");
  }
  return numbers;
}
