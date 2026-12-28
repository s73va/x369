import { fileURLToPath } from "node:url";
import { AirwallexSandbox } from "./airwallex.ts";
import { createAgentApp, nodeListener } from "./app.ts";
import { BlobStore } from "./store.ts";
import { Wallets } from "./wallet.ts";

// Entry point for the hosted sandbox (see scripts/build-vercel.mjs).
const inviteCode = process.env.X369_INVITE_CODE ?? "";
if (process.env.X369_ENV !== "sandbox" || inviteCode.length < 16) {
  throw new Error("Set X369_ENV=sandbox and X369_INVITE_CODE (16 characters or more)");
}

export default nodeListener(
  createAgentApp({
    wallets: new Wallets(new BlobStore(`agent-wallets/${process.env.VERCEL_ENV ?? "development"}`), {
      rail: AirwallexSandbox.fromEnv(process.env),
    }),
    inviteCode,
    publicDir: fileURLToPath(new URL("./public", import.meta.url)),
  }),
);
