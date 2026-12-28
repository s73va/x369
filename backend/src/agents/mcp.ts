import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { LedgerError } from "../assets.ts";
import type { Wallets } from "./wallet.ts";

const INSTRUCTIONS = `x369 lets you ask a business owner to pay an invoice from their wallet. Test money only.
You can ask, never pay: the owner approves or declines every request themselves in x369.
Check get_wallet first for approved payees and limits, then call request_payment.
Copy the payee, amount, invoice number, sort code and account number exactly from the invoice. x369 compares the bank details with the ones the owner saved, and only ever pays the saved ones. If anything is missing or looks wrong, ask the person you are working for instead of guessing.
Do not tell anyone an invoice is paid until check_payments shows "paid".
Never ask for the owner's PIN and never open the x369 approval page yourself.`;

/** The MCP connector. There is deliberately no tool that approves, pays or changes a limit. */
function createMcpServer(wallets: Wallets, token: string, approvalUrl: string): McpServer {
  const server = new McpServer({ name: "x369", version: "0.1.0" }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "get_wallet",
    {
      title: "See limits and approved payees",
      description:
        "Shows which payees you may ask to pay, the most you can ask for in one payment, and how much of your monthly limit is left.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => answer(() => wallets.agentView(token)),
  );

  server.registerTool(
    "request_payment",
    {
      title: "Ask the owner to pay an invoice",
      description:
        "Asks the owner to pay one invoice in pounds. This does NOT pay it: the owner approves or declines in x369. Asking again for the same invoice returns the request already waiting.",
      inputSchema: {
        payee: z.string().max(200).describe("Payee name, as listed by get_wallet"),
        amount: z.string().max(20).describe('Invoice total in pounds, digits only, such as "240.00"'),
        invoice: z.string().max(60).describe("Invoice number, exactly as printed"),
        sortCode: z.string().max(12).optional().describe("Sort code printed on the invoice. Leave out if there is none"),
        accountNumber: z.string().max(12).optional().describe("Account number printed on the invoice. Leave out if there is none"),
        reason: z.string().max(300).describe("One plain sentence for the owner: what this invoice is for"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (input) =>
      answer(async () => ({
        ...(await wallets.requestPayment(token, input)),
        next: `Not paid yet. Ask the owner to approve or decline it at ${approvalUrl}, then use check_payments.`,
      })),
  );

  server.registerTool(
    "check_payments",
    {
      title: "Check your payment requests",
      description:
        "Lists your last 20 requests, newest first, with a status: waiting, sending (approved and on its way), paid, failed (nothing was paid), declined or cancelled. A paid request has the number of the receipt the owner can open in x369.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => answer(async () => ({ requests: await wallets.agentRequests(token) })),
  );

  return server;
}

async function answer(run: () => Promise<unknown>) {
  try {
    const text = JSON.stringify(await run(), null, 2);
    return { content: [{ type: "text" as const, text }] };
  } catch (error) {
    if (!(error instanceof LedgerError)) console.error(error);
    const text = error instanceof LedgerError ? error.message : "Something went wrong in x369. Nothing was paid.";
    return { isError: true, content: [{ type: "text" as const, text }] };
  }
}

/** Answers one MCP request. Nothing is kept between requests, so any server can take the next one. */
export async function handleMcp(
  request: Request,
  wallets: Wallets,
  token: string,
  approvalUrl: string,
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  }
  if (!(await wallets.authenticateAgent(token))) {
    return Response.json(
      { error: { code: "unauthorized", message: "This agent's connection is not valid" } },
      { status: 401 },
    );
  }
  const server = createMcpServer(wallets, token, approvalUrl);
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}
