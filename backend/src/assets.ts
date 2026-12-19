// Assets the ledger can hold. Amounts are always integers in the asset's
// smallest unit (pence, cents, satoshis) and are carried as bigint so they
// never pass through floating point.
//
// Only fiat is enabled for the first milestone. The other assets are listed so
// the ledger and API already treat them as data, and are switched on one by
// one once a custody partner supports them.

export type AssetCode = "GBP" | "USD" | "USDC" | "XAU" | "BTC" | "ZEC";

export type AssetKind = "fiat" | "stablecoin" | "commodity" | "crypto";

export interface Asset {
  code: AssetCode;
  kind: AssetKind;
  /** Number of decimal places in one whole unit (2 for GBP, 8 for BTC). */
  decimals: number;
  enabled: boolean;
}

export const ASSETS: Readonly<Record<AssetCode, Asset>> = {
  GBP: { code: "GBP", kind: "fiat", decimals: 2, enabled: true },
  USD: { code: "USD", kind: "fiat", decimals: 2, enabled: true },
  USDC: { code: "USDC", kind: "stablecoin", decimals: 6, enabled: false },
  // Gold in troy ounces, to 1/10,000 oz.
  XAU: { code: "XAU", kind: "commodity", decimals: 4, enabled: false },
  BTC: { code: "BTC", kind: "crypto", decimals: 8, enabled: false },
  ZEC: { code: "ZEC", kind: "crypto", decimals: 8, enabled: false },
};

export function isAssetCode(value: unknown): value is AssetCode {
  return typeof value === "string" && Object.hasOwn(ASSETS, value);
}

/**
 * Returns the asset if it may be used. `alsoEnabled` switches on assets whose
 * rail is configured at runtime (USDC when a Blockradar testnet wallet is set).
 */
export function requireEnabledAsset(
  value: unknown,
  alsoEnabled: ReadonlySet<AssetCode> = new Set(),
): Asset {
  if (!isAssetCode(value)) {
    throw new LedgerError("unknown_asset", `Unknown asset: ${String(value)}`);
  }
  const asset = ASSETS[value];
  if (!asset.enabled && !alsoEnabled.has(asset.code)) {
    throw new LedgerError("asset_disabled", `${asset.code} is not enabled yet`);
  }
  return asset;
}

/** Parses "12.34" into minor units (1234n) for the given asset, exactly. */
export function parseAmount(text: string, asset: Asset): bigint {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) {
    throw new LedgerError("invalid_amount", `Not a positive decimal amount: ${text}`);
  }
  const whole = match[1] ?? "0";
  const fraction = match[2] ?? "";
  if (fraction.length > asset.decimals) {
    throw new LedgerError(
      "invalid_amount",
      `${asset.code} allows at most ${asset.decimals} decimal places`,
    );
  }
  return BigInt(whole + fraction.padEnd(asset.decimals, "0"));
}

/** Formats minor units back into a decimal string ("12.34"). */
export function formatAmount(minor: bigint, asset: Asset): string {
  const negative = minor < 0n;
  const digits = (negative ? -minor : minor).toString().padStart(asset.decimals + 1, "0");
  const whole = digits.slice(0, digits.length - asset.decimals);
  const fraction = digits.slice(digits.length - asset.decimals);
  const body = asset.decimals === 0 ? whole : `${whole}.${fraction}`;
  return negative ? `-${body}` : body;
}

export class LedgerError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "LedgerError";
    this.code = code;
  }
}
