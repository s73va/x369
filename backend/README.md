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

## Next

Postgres storage, user sign-up with identity checks (KYC for people, KYB for
businesses), GBP to USD exchange with quotes and fees, and a partner sandbox
for pay-in and pay-out.
