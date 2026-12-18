import { Ledger } from "./ledger/ledger.ts";
import { Payments } from "./payments.ts";
import { createApiServer } from "./http/server.ts";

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
const payments = new Payments(ledger);
const port = Number(process.env.PORT ?? 8080);

createApiServer({ ledger, payments, apiKey }).listen(port, () => {
  console.log(`x369 sandbox API listening on :${port}`);
});
