# x369 backend

The money side of x369. The phone apps exchange encrypted messages over
bitchat's mesh and Nostr transports; every payment is decided here: the
backend checks the user, writes the payment to a double-entry ledger, and (later)
tells a licensed partner to move the money.

**Sandbox only.** The ledger is in memory and the API uses one shared key, so
the server refuses to start unless `X369_ENV=sandbox`. No real money.

## Run

Needs Node.js 22.18 or newer (TypeScript runs directly, no build step).

```sh
cd backend
npm install
npm test            # ledger, amount and API tests
npm run typecheck
X369_ENV=sandbox X369_API_KEY="$(openssl rand -hex 24)" npm start
```

## What is here

| Path | What it does |
| --- | --- |
| `src/assets.ts` | Assets and exact amount parsing. GBP and USD are enabled; USDC, gold (XAU), BTC and ZEC are listed but off. |
| `src/ledger/` | Double-entry ledger: balanced transfers, no overdrafts on user accounts, idempotency keys, one-time reversals, append-only entries. |
| `src/payments.ts` | Sandbox deposits and same-currency payments between users. |
| `src/http/server.ts` | JSON API (below). |
| `src/agents/`, `public/` | Agent wallet: MCP connector, owner's page and limits (below). |
| `db/migrations/001_ledger.sql` | Postgres schema with the same rules, for when the ledger moves off memory. |

## API

All routes except `/health` need `Authorization: Bearer $X369_API_KEY`. Writes
need an `Idempotency-Key` header; repeating a request with the same key returns
the first result instead of moving money twice. Amounts are decimal strings.

| Method and path | Body | Result |
| --- | --- | --- |
| `GET /health` | | `{"status":"ok"}` |
| `POST /v1/accounts` | `{"ownerId","asset","name"?}` | New account with balance |
| `GET /v1/accounts/:id` | | Account with balance |
| `GET /v1/accounts/:id/entries` | | Ledger entries for the account |
| `POST /v1/sandbox/deposits` | `{"accountId","amount"}` | Transfer adding test money |
| `POST /v1/payments` | `{"fromAccountId","toAccountId","amount","description"?}` | Transfer |
| `GET /v1/transfers/:id` | | Transfer |
| `POST /v1/transfers/:id/reverse` | | Reversing transfer |

Errors come back as `{"error":{"code","message"}}`, for example
`insufficient_funds` (422), `idempotency_conflict` (409) or `asset_disabled` (400).

## Agent wallet

Lets an AI agent (Claude, Codex or anything that speaks MCP) ask a business to
pay an invoice, with the owner approving each payment on a web page. Test money
only, and separate from the API above.

```sh
X369_ENV=sandbox X369_INVITE_CODE="$(openssl rand -hex 16)" npm run agents
```

Open the link it prints, choose a PIN, add an agent and paste the address it
gives you into the agent. Set `X369_DATA_DIR` to keep wallets after a restart.

- **An agent can only ask.** Its tools are `get_wallet`, `request_payment` and
  `check_payments`. Approving a payment, raising a limit, adding a payee and
  switching an agent on need the owner's PIN. Declining and switching off need
  only the owner's link.
- Each agent has its own address, monthly limit, limit for one payment and list
  of approved payees. Limits are checked when it asks and again on approval.
- The same invoice from the same payee can't be waiting or paid twice.
- **Checks before paying.** Suppliers have saved bank details, and money only
  ever goes to those. If the invoice's details differ, the payment stops until
  the owner sorts it out. A new supplier, changed bank details, a name that
  doesn't match the account, or an amount over the limit you set needs two
  different people. The second person has their own link and PIN, and can only
  approve or decline. Once they join, the owner can't replace them or raise the
  amount.
- Every payment gets a receipt: which agent asked and why, who approved it, what
  was checked, and the limits as they were at that moment. Later changes to the
  agent don't alter it. Agent names are the owner's own labels, not verified.
- Five wrong PINs lock the wallet for 15 minutes.

Known limits of this version: an agent's address contains its secret, so it can
end up in logs (it can be sent as a bearer token to `/mcp` instead). The PIN
does not protect against an agent that can see the owner typing it, so approve
from a phone, not from a computer the agent controls. The owner could open the
second person's link themselves, because x369 does not check who anyone is. A
second person who loses their PIN can't be replaced; open a new test wallet.

### Test payouts through Airwallex

With `AIRWALLEX_CLIENT_ID` and `AIRWALLEX_API_KEY` set, approved payments go out
as GBP payouts from that Airwallex **sandbox** account. The sandbox address is
fixed in the code, so this can't move real money. Without them, payments only
move inside the wallet. The key needs write access to Transfers, Beneficiaries
(for the name check) and Simulations (to move test payouts along).

The approval is saved before Airwallex is called. If the answer is lost, x369
looks the payout up by its own id before trying again, so one approval can't
become two payouts. If Airwallex refuses or the payout fails, the money goes
back to the wallet. A payout that fails after Airwallex reported it paid is not
picked up yet. Every wallet on one server shares the same Airwallex account, and
the supplier's address sent with a payout is a placeholder.

`npm run build:vercel` builds the hosted version, which keeps each wallet as a
private Vercel Blob file and saves only if nobody else changed it first.

## Next

Postgres storage, user sign-up with identity checks (KYC for people, KYB for
businesses), GBP to USD exchange with quotes and fees, and a partner sandbox
for pay-in and pay-out.
