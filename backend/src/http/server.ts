import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { ASSETS, LedgerError, formatAmount, parseAmount } from "../assets.ts";
import type { Ledger } from "../ledger/ledger.ts";
import type { Account, Entry, Transfer } from "../ledger/types.ts";
import type { Payments } from "../payments.ts";

const MAX_BODY_BYTES = 64 * 1024;

const STATUS_BY_CODE: Record<string, number> = {
  unauthorized: 401,
  not_found: 404,
  account_not_found: 404,
  transfer_not_found: 404,
  idempotency_conflict: 409,
  already_reversed: 409,
  insufficient_funds: 422,
  body_too_large: 413,
};

export interface ServerOptions {
  ledger: Ledger;
  payments: Payments;
  /** Shared secret callers send as "Authorization: Bearer <key>". */
  apiKey: string;
}

/**
 * Sandbox HTTP API. Amounts travel as decimal strings ("12.50") and are
 * converted to integer minor units at the edge. Every write takes an
 * Idempotency-Key header so a retried request never moves money twice.
 */
export function createApiServer(options: ServerOptions): Server {
  const expectedAuth = Buffer.from(`Bearer ${options.apiKey}`);

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname.replace(/\/+$/, "") || "/";

      if (req.method === "GET" && path === "/health") {
        return send(res, 200, { status: "ok", environment: "sandbox" });
      }

      const given = Buffer.from(req.headers.authorization ?? "");
      if (given.length !== expectedAuth.length || !timingSafeEqual(given, expectedAuth)) {
        throw new LedgerError("unauthorized", "Missing or wrong API key");
      }

      const segments = path.split("/").filter(Boolean);
      const [version, resource, id, action] = segments;
      if (version !== "v1") throw new LedgerError("not_found", "No such route");

      if (resource === "accounts" && req.method === "POST" && segments.length === 2) {
        const body = await readJson(req);
        const account = await options.payments.openUserAccount(
          stringField(body, "ownerId"),
          body.asset,
          typeof body.name === "string" ? body.name : undefined,
        );
        return send(res, 201, await accountView(options.ledger, account));
      }
      if (resource === "accounts" && req.method === "GET" && id && segments.length === 3) {
        const account = await options.ledger.getAccount(id);
        return send(res, 200, await accountView(options.ledger, account));
      }
      if (resource === "accounts" && req.method === "GET" && id && action === "entries") {
        const account = await options.ledger.getAccount(id);
        const entries = await options.ledger.entries(id);
        return send(res, 200, { entries: entries.map((e) => entryView(account, e)) });
      }
      if (resource === "payments" && req.method === "POST" && segments.length === 2) {
        const body = await readJson(req);
        const from = await options.ledger.getAccount(stringField(body, "fromAccountId"));
        const transfer = await options.payments.pay({
          fromAccountId: from.id,
          toAccountId: stringField(body, "toAccountId"),
          amount: parseAmount(stringField(body, "amount"), ASSETS[from.asset]),
          idempotencyKey: idempotencyKey(req),
          description: typeof body.description === "string" ? body.description : undefined,
        });
        return send(res, 201, await transferView(options.ledger, transfer));
      }
      if (resource === "sandbox" && id === "deposits" && req.method === "POST") {
        const body = await readJson(req);
        const account = await options.ledger.getAccount(stringField(body, "accountId"));
        const transfer = await options.payments.sandboxDeposit(
          account.id,
          parseAmount(stringField(body, "amount"), ASSETS[account.asset]),
          idempotencyKey(req),
        );
        return send(res, 201, await transferView(options.ledger, transfer));
      }
      if (resource === "transfers" && req.method === "GET" && id && segments.length === 3) {
        return send(res, 200, await transferView(options.ledger, await options.ledger.getTransfer(id)));
      }
      if (resource === "transfers" && req.method === "POST" && id && action === "reverse") {
        const transfer = await options.ledger.reverse(id, idempotencyKey(req));
        return send(res, 201, await transferView(options.ledger, transfer));
      }
      throw new LedgerError("not_found", "No such route");
    } catch (error) {
      if (error instanceof LedgerError) {
        return send(res, STATUS_BY_CODE[error.code] ?? 400, {
          error: { code: error.code, message: error.message },
        });
      }
      console.error(error);
      return send(res, 500, { error: { code: "internal", message: "Internal error" } });
    }
  });
}

async function accountView(ledger: Ledger, account: Account) {
  return {
    id: account.id,
    ownerId: account.ownerId,
    asset: account.asset,
    name: account.name,
    balance: formatAmount(await ledger.balance(account.id), ASSETS[account.asset]),
    createdAt: account.createdAt,
  };
}

function entryView(account: Account, entry: Entry) {
  const asset = ASSETS[account.asset];
  return {
    transferId: entry.transferId,
    amount: formatAmount(entry.amount, asset),
    balanceAfter: formatAmount(entry.balanceAfter, asset),
    createdAt: entry.createdAt,
  };
}

async function transferView(ledger: Ledger, transfer: Transfer) {
  const postings = [];
  for (const posting of transfer.postings) {
    const account = await ledger.getAccount(posting.accountId);
    postings.push({
      accountId: posting.accountId,
      asset: account.asset,
      amount: formatAmount(posting.amount, ASSETS[account.asset]),
    });
  }
  return {
    id: transfer.id,
    description: transfer.description,
    reverses: transfer.reverses,
    postings,
    createdAt: transfer.createdAt,
  };
}

function idempotencyKey(req: IncomingMessage): string {
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !key.trim() || key.length > 200) {
    throw new LedgerError("missing_idempotency_key", "Send an Idempotency-Key header");
  }
  return key.trim();
}

function stringField(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (typeof value !== "string" || !value.trim()) {
    throw new LedgerError("invalid_request", `${name} is required`);
  }
  return value.trim();
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new LedgerError("body_too_large", "Request body is too large");
    chunks.push(chunk as Buffer);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new LedgerError("invalid_request", "Body is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new LedgerError("invalid_request", "Body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}
