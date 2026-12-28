import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { AirwallexSandbox } from "./airwallex.ts";
import { createAgentApp, nodeListener } from "./app.ts";
import { LocalStore } from "./store.ts";
import { Wallets } from "./wallet.ts";

// Runs the agent wallet on one computer. Hosted version: scripts/build-vercel.mjs.
if (process.env.X369_ENV !== "sandbox") {
  console.error("x369 agent wallet: set X369_ENV=sandbox. Test money only.");
  process.exit(1);
}
const inviteCode = process.env.X369_INVITE_CODE ?? "";
if (inviteCode.length < 16) {
  console.error("x369 agent wallet: set X369_INVITE_CODE to a random value of at least 16 characters.");
  process.exit(1);
}

const app = createAgentApp({
  wallets: new Wallets(new LocalStore(process.env.X369_DATA_DIR ?? null), {
    rail: AirwallexSandbox.fromEnv(process.env),
  }),
  inviteCode,
  publicDir: fileURLToPath(new URL("../../public", import.meta.url)),
});
const port = Number(process.env.PORT ?? 8090);
createServer(nodeListener(app)).listen(port, "127.0.0.1", () => {
  console.log(`x369 agent wallet: http://localhost:${port}/#invite=${inviteCode}`);
});
