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
| `src/rails/blockradar.ts` | Small client for Blockradar's wallet API: deposit addresses, withdrawals, webhook signatures. |
| `src/rails/usdc.ts` | USDC on a Blockradar **testnet** wallet, behind the ledger (below). |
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

| `POST /v1/usdc/withdrawals` | `{"accountId","toAddress","amount"}` | Sends USDC on-chain; `status` is `PENDING`, then `SUCCESS` or `FAILED` (refunded) |
| `GET /v1/usdc/withdrawals/:id` | | Withdrawal |
| `POST /v1/webhooks/blockradar` | Blockradar event | Signed by Blockradar (`x-blockradar-signature`), no bearer key |

Errors come back as `{"error":{"code","message"}}`, for example
`insufficient_funds` (422), `idempotency_conflict` (409) or `asset_disabled` (400).

## USDC on Blockradar testnet

Optional. With these set, USDC is switched on and backed by real testnet USDC
in a [Blockradar](https://www.blockradar.co) Test Mode wallet:

```sh
BLOCKRADAR_API_KEY=...         # the master wallet's API key (Test Mode)
BLOCKRADAR_WALLET_ID=...       # the master wallet's ID
BLOCKRADAR_USDC_ASSET_ID=...   # the wallet's own USDC asset ID (Wallet > Assets)
BLOCKRADAR_CHAIN=base-sepolia  # shown to users, default base-sepolia
```

How it works:

- Opening a `USDC` account (`POST /v1/accounts`) also creates a Blockradar
  deposit address; the account view then has `depositAddress` and `chain`.
- Fund it by sending testnet USDC there (for Base Sepolia, the
  [Circle faucet](https://faucet.circle.com)). Blockradar's confirmed
  `deposit.success` webhook credits the account once. Sandbox top-ups are
  refused for USDC so balances match the chain.
- Payments between x369 users are ordinary ledger transfers: instant, free,
  nothing on-chain.
- `POST /v1/usdc/withdrawals` debits the account and asks Blockradar to send
  from the master wallet. If Blockradar refuses, or later reports
  `withdraw.failed`/`withdraw.cancelled`, the money is refunded.
- Mainnet events are ignored.

Setup in Blockradar: switch the dashboard to Test Mode, create a master wallet
on Base (testnet), keep auto-sweep on, top the master wallet up with a little
Base Sepolia ETH for gas, and set the webhook URL to
`https://<your backend>/v1/webhooks/blockradar`. The backend must be reachable
from the internet for webhooks (a tunnel works for testing).

Limits for now: state is in memory, so a restart forgets deposit addresses
(deposits to them are then ignored, not lost: they stay in the Blockradar
wallet). One chain at a time.

## Next

Postgres storage, user sign-up with identity checks (KYC for people, KYB for
businesses), GBP to USD exchange with quotes and fees, and a partner sandbox
for pay-in and pay-out.
