import { Ledger } from "./ledger/ledger.ts";
import { Payments } from "./payments.ts";
import { createApiServer } from "./http/server.ts";
import { BlockradarClient } from "./rails/blockradar.ts";
import { UsdcRail } from "./rails/usdc.ts";

// The ledger is in memory and the API has a single shared key, so this server
// must never hold real money. It refuses to start outside the sandbox.
if (process.env.X369_ENV !== "sandbox") {
  console.error("x369 backend: set X369_ENV=sandbox. Production mode does not exist yet.");
  process.exit(1);
}
const apiKey = process.env.X369_API_KEY ?? "";
if (apiKey.length < 32) {
  console.error("x369 backend: set X369_API_KEY to a random value of at least 32 characters.");
  process.exit(1);
}

const ledger = new Ledger();

// USDC on a Blockradar Test Mode wallet. Optional: without these, USDC stays off.
const blockradar = process.env.BLOCKRADAR_API_KEY
  ? new BlockradarClient({
      apiKey: process.env.BLOCKRADAR_API_KEY,
      walletId: required("BLOCKRADAR_WALLET_ID"),
      usdcAssetId: required("BLOCKRADAR_USDC_ASSET_ID"),
      chain: process.env.BLOCKRADAR_CHAIN ?? "base-sepolia",
    })
  : null;
const usdc = blockradar
  ? { rail: new UsdcRail(ledger, blockradar), verifySignature: blockradar.verifySignature.bind(blockradar) }
  : undefined;

const payments = new Payments(ledger, { railAssets: new Set(usdc ? (["USDC"] as const) : []) });
const port = Number(process.env.PORT ?? 8080);

createApiServer({ ledger, payments, apiKey, usdc }).listen(port, () => {
  console.log(`x369 sandbox API listening on :${port}`);
  console.log(usdc ? `USDC on: Blockradar testnet wallet (${usdc.rail.chain})` : "USDC off: Blockradar not configured");
});

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`x369 backend: ${name} is required when BLOCKRADAR_API_KEY is set.`);
    process.exit(1);
  }
  return value;
}
