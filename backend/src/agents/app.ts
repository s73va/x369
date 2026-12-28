import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { LedgerError } from "../assets.ts";
import { handleMcp } from "./mcp.ts";
import type { AgentSettings, PayeeSettings, Wallets } from "./wallet.ts";

const MAX_BODY_BYTES = 64 * 1024;

const PAGES: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
};

const HEADERS = {
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex",
};

const STATUS_BY_CODE: Record<string, number> = {
  unauthorized: 401,
  wrong_pin: 403,
  wrong_invite: 403,
  not_found: 404,
  already_decided: 409,
  duplicate: 409,
  insufficient_funds: 422,
  pin_locked: 429,
  busy: 503,
};

export interface AppOptions {
  wallets: Wallets;
  /** Needed to open a new wallet, so strangers can't fill the sandbox. */
  inviteCode: string;
  /** Folder with the owner's page. */
  publicDir: string;
}

/** The owner's page, the API behind it, and the MCP connector for agents. */
export function createAgentApp(options: AppOptions) {
  return async (request: Request): Promise<Response> => {
    let response: Response;
    try {
      response = await route(request, options);
    } catch (error) {
      if (error instanceof LedgerError) {
        response = Response.json(
          { error: { code: error.code, message: error.message } },
          { status: STATUS_BY_CODE[error.code] ?? 400 },
        );
      } else {
        console.error(error);
        response = Response.json(
          { error: { code: "internal", message: "Something went wrong. Nothing was paid." } },
          { status: 500 },
        );
      }
    }
    for (const [name, value] of Object.entries(HEADERS)) response.headers.set(name, value);
    return response;
  };
}

async function route(request: Request, options: AppOptions): Promise<Response> {
  const { wallets } = options;
  const url = new URL(request.url);
  const path = url.pathname;
  const parts = path.split("/").filter(Boolean);

  const page = PAGES[path];
  if (page && request.method === "GET") {
    const body = await readFile(join(options.publicDir, page.file));
    return new Response(body, { headers: { "content-type": page.type } });
  }

  // Codex and Claude Code can send the token as a header. Apps that only
  // accept an address get it as the last part of the address.
  if (parts[0] === "mcp" && parts.length <= 2) {
    return handleMcp(request, wallets, parts[1] ?? bearer(request), `${url.origin}/`);
  }

  if (parts[0] !== "api") throw new LedgerError("not_found", "No such page");
  const [, resource, id, action] = parts;
  const { method } = request;
  const done = () => Response.json({ ok: true });

  if (method === "GET" && resource === "wallet" && parts.length === 2) {
    return Response.json(await wallets.overview(bearer(request)));
  }
  if (method === "GET" && resource === "payments.csv" && parts.length === 2) {
    return new Response(await wallets.exportCsv(bearer(request)), {
      headers: { "content-type": "text/csv; charset=utf-8" },
    });
  }
  if (method !== "POST") throw new LedgerError("not_found", "No such route");
  const body = await readJson(request);

  if (resource === "wallets" && parts.length === 2) {
    if (!sameSecret(body.invite, options.inviteCode)) {
      throw new LedgerError("wrong_invite", "That invite link is not valid");
    }
    return Response.json(await wallets.create(body.name, body.pin), { status: 201 });
  }

  // The owner's key, or for approving and declining, the second person's.
  const owner = bearer(request);
  // A missing PIN must never be read as "no PIN needed", which is null.
  const pin = body.pin ?? "";
  const settings = body as Partial<AgentSettings>;
  if (resource === "agents" && parts.length === 2) {
    return Response.json(await wallets.addAgent(owner, pin, settings), { status: 201 });
  }
  if (resource === "agents" && id && parts.length === 3) {
    await wallets.updateAgent(owner, pin, id, settings);
    return done();
  }
  if (resource === "agents" && id && action === "off" && parts.length === 4) {
    await wallets.switchAgentOff(owner, id);
    return done();
  }
  if (resource === "agents" && id && action === "on" && parts.length === 4) {
    await wallets.switchAgentOn(owner, pin, id);
    return done();
  }
  if (resource === "payees" && parts.length === 2) {
    return Response.json(await wallets.addPayee(owner, pin, body as Partial<PayeeSettings>), { status: 201 });
  }
  if (resource === "payees" && id && parts.length === 3) {
    await wallets.updatePayee(owner, pin, id, body as Partial<PayeeSettings>);
    return done();
  }
  if (resource === "approver" && parts.length === 2) {
    return Response.json(await wallets.inviteApprover(owner, pin, body.name), { status: 201 });
  }
  if (resource === "approver" && id === "join" && parts.length === 3) {
    await wallets.joinAsApprover(owner, pin);
    return done();
  }
  if (resource === "two-people-over" && parts.length === 2) {
    await wallets.setTwoPeopleOver(owner, pin, body.amount);
    return done();
  }
  if (resource === "requests" && id && action === "approve" && parts.length === 4) {
    return Response.json(await wallets.approve(owner, pin, id));
  }
  if (resource === "requests" && id && action === "check" && parts.length === 4) {
    return Response.json(await wallets.checkPayout(owner, id));
  }
  if (resource === "requests" && id && action === "decline" && parts.length === 4) {
    await wallets.decline(owner, id);
    return done();
  }
  throw new LedgerError("not_found", "No such route");
}

/** Lets Node's own HTTP server, and hosts that use its shape, run the app. */
export function nodeListener(app: (request: Request) => Promise<Response>) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY_BYTES) {
          res.writeHead(413, { connection: "close" }).end();
          return;
        }
        chunks.push(chunk as Buffer);
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
      const scheme = headers.get("x-forwarded-proto") === "https" ? "https" : "http";
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const response = await app(
        new Request(new URL(req.url ?? "/", `${scheme}://${req.headers.host ?? "localhost"}`), {
          method: req.method,
          headers,
          body: hasBody ? Buffer.concat(chunks) : undefined,
        }),
      );
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      console.error(error);
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  };
}

function bearer(request: Request): string {
  return /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
}

function sameSecret(given: unknown, expected: string): boolean {
  if (typeof given !== "string") return false;
  const hash = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(hash(given), hash(expected));
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const raw = await request.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw || "{}");
  } catch {
    throw new LedgerError("invalid_request", "Body is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new LedgerError("invalid_request", "Body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}
