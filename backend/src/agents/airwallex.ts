import type { BankDetails } from "./checks.ts";

// Sends approved payments as test payouts from an Airwallex sandbox account.
// The address is fixed to the sandbox on purpose: there is no setting that
// makes this move real money.
const BASE = "https://api.sandbox.airwallex.com";
const TIMEOUT_MS = 7000;

export type PayoutStatus = "sending" | "paid" | "failed";

export interface Payout {
  id: string;
  status: PayoutStatus;
  /** Airwallex's own word for the status. */
  detail: string;
}

export interface PayoutOrder {
  /** Stays the same for every try, so one approval can never become two payouts. */
  requestId: string;
  /** Pounds, such as "240.00". */
  amount: string;
  payee: string;
  bank: BankDetails;
  reference: string;
}

export type NameCheck = "match" | "close" | "different" | "no-account" | "not-checked";

/** Whatever moves the money once people have approved it. */
export interface PayoutRail {
  /** Throws PayoutRefused only when it is certain that no payout was made. */
  send(order: PayoutOrder): Promise<Payout>;
  /** Looks a payout up by our own id, for when we never heard back about it. */
  find(requestId: string): Promise<Payout | null>;
  /** Reads the latest status. */
  check(payoutId: string): Promise<Payout>;
  /** Asks whether the name belongs to the account. Never throws. */
  checkName(bank: BankDetails): Promise<NameCheck>;
}

/** The payout definitely does not exist, so the money can go back into the wallet. */
export class PayoutRefused extends Error {}

class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(status: number, body: Record<string, unknown>) {
    super(String(body.message ?? `Airwallex answered ${status}`).slice(0, 300));
    this.status = status;
    this.code = String(body.code ?? "");
    this.details = (body.details ?? {}) as Record<string, unknown>;
  }
}

export class AirwallexSandbox implements PayoutRail {
  readonly #clientId: string;
  readonly #apiKey: string;
  readonly #fetch: typeof fetch;
  #token: { value: string; until: number } | null = null;

  constructor(keys: { clientId: string; apiKey: string }, fetcher: typeof fetch = fetch) {
    this.#clientId = keys.clientId;
    this.#apiKey = keys.apiKey;
    this.#fetch = fetcher;
  }

  /** Returns null when the keys are not set, which leaves the wallet in practice mode. */
  static fromEnv(env: Record<string, string | undefined>): AirwallexSandbox | null {
    const clientId = env.AIRWALLEX_CLIENT_ID?.trim();
    const apiKey = env.AIRWALLEX_API_KEY?.trim();
    return clientId && apiKey ? new AirwallexSandbox({ clientId, apiKey }) : null;
  }

  async send(order: PayoutOrder): Promise<Payout> {
    let token: string;
    try {
      token = await this.#login();
    } catch (error) {
      // Nothing has been asked for yet, so this is always safe to undo.
      console.error("Airwallex login failed", error);
      throw new PayoutRefused(
        !(error instanceof ApiError)
          ? "Airwallex could not be reached"
          : error.status === 401
            ? "Airwallex did not accept the test account's keys"
            : `Airwallex refused the login (${error.status})`,
      );
    }
    try {
      return toPayout(
        await this.#call(token, "POST", "/api/v1/transfers/create", {
          request_id: order.requestId,
          transfer_amount: order.amount,
          transfer_currency: "GBP",
          source_currency: "GBP",
          transfer_method: "LOCAL",
          reason: "goods_purchased",
          reference: bankReference(order.reference),
          beneficiary: {
            type: "BANK_ACCOUNT",
            entity_type: "COMPANY",
            company_name: order.payee,
            // Suppliers' addresses are not collected yet. This is only ever sent to the sandbox.
            address: {
              country_code: "GB",
              city: "London",
              postcode: "EC1A 1BB",
              street_address: "1 Sandbox Street",
            },
            bank_details: { ...bankFields(order.bank), account_currency: "GBP" },
          },
        }),
      );
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      // Already made by an earlier try whose answer never reached us.
      if (/duplicate/.test(error.code) && typeof error.details.id === "string") {
        return this.check(error.details.id);
      }
      const certain =
        [400, 403, 404, 422].includes(error.status) &&
        !/duplicate|pending|unavailable/.test(error.code);
      if (!certain) throw error;
      const fields = Array.isArray(error.details.errors)
        ? error.details.errors.map((e: { source?: unknown }) => String(e?.source ?? "")).filter(Boolean)
        : [];
      throw new PayoutRefused(
        error.status === 403
          ? "The Airwallex key is not allowed to make transfers"
          : `Airwallex refused it: ${error.message}${fields.length ? ` (${fields.join(", ")})` : ""}`,
      );
    }
  }

  async find(requestId: string): Promise<Payout | null> {
    const found = await this.#call(
      await this.#login(),
      "GET",
      // Without page=0 Airwallex only looks back 30 days.
      `/api/v1/transfers?page=0&request_id=${encodeURIComponent(requestId)}`,
    );
    const items = Array.isArray(found.items) ? (found.items as Record<string, unknown>[]) : [];
    // Compare again here, in case the filter is ever ignored.
    const match = items.find((item) => item.request_id === requestId);
    return match ? toPayout(match) : null;
  }

  async check(payoutId: string): Promise<Payout> {
    const token = await this.#login();
    const path = `/api/v1/transfers/${encodeURIComponent(payoutId)}`;
    const payout = toPayout(await this.#call(token, "GET", path));
    // No bank sits behind the sandbox, so Airwallex offers this call to move a
    // test payout along. One step per check, and it needs its own permission.
    const next = { SCHEDULED: "PROCESSING", PROCESSING: "SENT", SENT: "PAID" }[payout.detail];
    if (!next) return payout;
    try {
      await this.#call(
        token,
        "POST",
        `/api/v1/simulation/transfers/${encodeURIComponent(payoutId)}/transition`,
        { next_status: next },
      );
    } catch (error) {
      console.warn("Airwallex did not move the test payout along", error);
      return payout;
    }
    return toPayout(await this.#call(token, "GET", path));
  }

  async checkName(bank: BankDetails): Promise<NameCheck> {
    try {
      const { bank_country_code, ...rest } = bankFields(bank);
      const answer = await this.#call(await this.#login(), "POST", "/api/v1/beneficiaries/verify_account", {
        entity_type: "COMPANY",
        transfer_method: "LOCAL",
        bank_details: { bank_country_code, ...rest },
      });
      if (answer.code === "INVALID") return "no-account";
      if (answer.code !== "VERIFIED") return "not-checked";
      const result = String((answer.details as Record<string, unknown>)?.account_name_match_result ?? "");
      if (result === "FULL_MATCH") return "match";
      // Covers PARTIAL_MATCH and right-name-but-personal-account results.
      if (/^(PARTIAL|FULL)_MATCH/.test(result)) return "close";
      return result === "NO_MATCH" ? "different" : "not-checked";
    } catch (error) {
      console.warn("Airwallex name check unavailable", error);
      return "not-checked";
    }
  }

  /** Tokens last 30 minutes, and Airwallex asks for them to be reused. */
  async #login(): Promise<string> {
    if (this.#token && this.#token.until > Date.now()) return this.#token.value;
    const body = await this.#request("POST", "/api/v1/authentication/login", {
      "x-client-id": this.#clientId,
      "x-api-key": this.#apiKey,
    });
    if (typeof body.token !== "string") throw new Error("Airwallex login returned no token");
    this.#token = { value: body.token, until: Date.now() + 25 * 60 * 1000 };
    return body.token;
  }

  async #call(token: string, method: string, path: string, body?: unknown) {
    try {
      return await this.#request(method, path, { authorization: `Bearer ${token}` }, body);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) this.#token = null;
      throw error;
    }
  }

  async #request(method: string, path: string, headers: Record<string, string>, body?: unknown) {
    const res = await this.#fetch(BASE + path, {
      method,
      headers: { "content-type": "application/json", "user-agent": "x369-agent-wallet/0.1", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      if (res.ok) throw new Error("Airwallex sent an answer x369 could not read");
      // A refusal that is not JSON comes from something in front of the API, so keep its words.
      const words = text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
      json = { message: `Answered ${res.status} by ${res.headers.get("server") ?? "unknown"}: ${words}` };
    }
    if (!res.ok) throw new ApiError(res.status, json);
    return json;
  }
}

function toPayout(transfer: Record<string, unknown>): Payout {
  if (typeof transfer.id !== "string") throw new Error("Airwallex sent a transfer without an id");
  const detail = String(transfer.status ?? "");
  const status =
    detail === "PAID"
      ? "paid"
      : ["FAILED", "CANCELLED", "APPROVAL_REJECTED"].includes(detail)
        ? "failed"
        : "sending";
  return { id: transfer.id, status, detail };
}

const bankFields = (bank: BankDetails) => ({
  bank_country_code: "GB",
  account_name: bank.accountName,
  account_number: bank.accountNumber,
  account_routing_type1: "sort_code",
  account_routing_value1: bank.sortCode,
});

/** UK bank references allow 18 plain characters. */
const bankReference = (text: string) =>
  text.replace(/[^A-Za-z0-9 -]/g, "").trim().slice(0, 18) || "Invoice";
