# x369

**Payments inside a private chat, with a person in control of the money.**

x369 adds a wallet to an encrypted messaging app. It is a test project by Sachin, built through CypherPunk.

> **Test money only.** x369 cannot move real money. The code has not had a security audit, so do not rely on it for real payments or sensitive messages.

## What works today

- **Wallet in the chat app:** type `/wallet` on iPhone or [Android](https://github.com/s73va/x369-android) to open a test account, add test money and pay another account.
- **Payment records that balance:** every payment is written to a double-entry ledger. An account cannot go below zero, and sending the same request twice pays only once.
- **Test accounts in GBP and USD.**

## In progress: safe payments by AI agents

An AI agent can ask to pay an invoice, but it cannot approve one.

- The owner sets which suppliers can be paid, a limit for one payment and a monthly limit.
- The owner approves or declines each payment with a PIN.
- Each payment gets a receipt showing which agent asked, why, and that the owner approved it.

This is not in the main version yet. See the [open work](https://github.com/s73va/x369/pull/10), including its known limits.

## Run the payments backend

You need Node.js 22.18 or newer.

```sh
cd backend
npm install
npm test
```

How the ledger works and how to start the server: [backend/README.md](backend/README.md).

## Built on bitchat

The messaging part comes from [bitchat](https://github.com/permissionlesstech/bitchat), which is in the public domain. The Bluetooth and internet chat, and its encryption, are the work of the bitchat contributors.

x369 is a separate project, not the official bitchat app. To use bitchat itself, get it from the bitchat project.

The x369 work is mainly in `backend/` and `bitchat/X369/`. Much of the code was written with Claude, an AI coding assistant.

## License

Public domain. See [LICENSE](LICENSE).
