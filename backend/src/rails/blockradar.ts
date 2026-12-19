import { createHmac, timingSafeEqual } from "node:crypto";
import { LedgerError } from "../assets.ts";

/**
 * Minimal client for the Blockradar wallet API (https://docs.blockradar.co).
 * x369 uses one Blockradar master wallet on one chain, gives each user a child
 * address in it, and sends withdrawals from the master wallet (deposits are
 * auto-swept there). Only the calls x369 needs are here.
 *
 * Testnet only for now: the wallet must be created in Blockradar's Test Mode.
 */
export interface BlockradarConfig {
  apiKey: string;
  /** Master wallet ID (one wallet per chain). */
  walletId: string;
  /** The wallet-specific USDC asset ID, from the wallet's Assets list. */
  usdcAssetId: string;
  /** Chain name for display, for example "base-sepolia". */
  chain: string;
  baseUrl?: string;
  fetch?: typeof fetch;
}

export interface BlockradarAddress {
  id: string;
  address: string;
}

export interface BlockradarWithdrawal {
  id: string;
  status: string;
  hash: string | null;
}

/** The fields of a Blockradar webhook event that x369 reads. */
export interface BlockradarEvent {
  event: string;
  data: {
    id: string;
    reference?: string | null;
    amount?: string;
    status?: string;
    confirmed?: boolean;
    hash?: string | null;
    network?: string;
    recipientAddress?: string;
    asset?: { id?: string; symbol?: string };
    address?: { id?: string; address?: string } | null;
    metadata?: Record<string, unknown> | null;
  };
}

export class BlockradarClient {
  readonly config: BlockradarConfig;
  readonly #fetch: typeof fetch;
  readonly #baseUrl: string;

  constructor(config: BlockradarConfig) {
    this.config = config;
    this.#fetch = config.fetch ?? fetch;
    this.#baseUrl = (config.baseUrl ?? "https://api.blockradar.co").replace(/\/+$/, "");
  }

  /** Creates a child deposit address. Deposits to it are swept to the master wallet. */
  async createAddress(name: string, metadata: Record<string, string>): Promise<BlockradarAddress> {
    const data = await this.#call("POST", `/v1/wallets/${this.config.walletId}/addresses`, {
      name,
      metadata,
      disableAutoSweep: false,
      enableGaslessWithdraw: false,
    });
    if (typeof data.id !== "string" || typeof data.address !== "string") {
      throw new LedgerError("rail_error", "Blockradar returned an address without an id");
    }
    return { id: data.id, address: data.address };
  }

  /** Sends USDC from the master wallet to an outside address. */
  async withdrawUsdc(input: {
    address: string;
    amount: string;
    reference: string;
    metadata: Record<string, string>;
  }): Promise<BlockradarWithdrawal> {
    const data = await this.#call("POST", `/v1/wallets/${this.config.walletId}/withdraw`, {
      assetId: this.config.usdcAssetId,
      address: input.address,
      amount: input.amount,
      reference: input.reference,
      metadata: input.metadata,
    });
    if (typeof data.id !== "string") {
      throw new LedgerError("rail_error", "Blockradar returned a withdrawal without an id");
    }
    return {
      id: data.id,
      status: typeof data.status === "string" ? data.status : "PENDING",
      hash: typeof data.hash === "string" ? data.hash : null,
    };
  }

  /**
   * Checks the x-blockradar-signature header: hex HMAC-SHA512 of the raw body,
   * keyed with the API key. Checked on the raw bytes, not re-serialised JSON.
   */
  verifySignature(rawBody: Buffer, signature: string | undefined): boolean {
    if (!signature) return false;
    const expected = createHmac("sha512", this.config.apiKey).update(rawBody).digest();
    const given = Buffer.from(signature.trim(), "hex");
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  async #call(method: string, path: string, body: unknown): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await this.#fetch(`${this.#baseUrl}${path}`, {
        method,
        headers: { "content-type": "application/json", "x-api-key": this.config.apiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new LedgerError("rail_unavailable", `Blockradar could not be reached: ${String(error)}`);
    }
    const json = (await res.json().catch(() => null)) as { data?: unknown; message?: unknown } | null;
    if (!res.ok) {
      const message = typeof json?.message === "string" ? json.message : `HTTP ${res.status}`;
      throw new LedgerError("rail_error", `Blockradar refused the request: ${message}`);
    }
    if (!json || typeof json.data !== "object" || json.data === null) {
      throw new LedgerError("rail_error", "Blockradar returned no data");
    }
    return json.data as Record<string, unknown>;
  }
}
