import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Switchboard } from "../service.js";
import { bearerToken, tokensEqual } from "../shared/auth.js";
import { HttpError, readJsonBody, sendJson } from "../shared/http.js";
import { log } from "../shared/logger.js";
import { VERSION } from "../shared/version.js";
import { HOP_HEADER } from "../fleet/fleet.js";
import { buildMcpServer } from "./tools.js";

export interface HttpOptions {
  token: string;
  maxPromptChars: number;
}

/** The JSON-RPC method of an MCP request, plus the tool name for tools/call; never arguments. */
function rpcOf(body: unknown): string | undefined {
  if (Array.isArray(body)) {
    const each = body.map((m) => rpcOne(m) ?? "?");
    return `batch ${body.length}: ${each.join(", ")}`.slice(0, 300);
  }
  return rpcOne(body);
}

function rpcOne(msg: unknown): string | undefined {
  if (!msg || typeof msg !== "object") return undefined;
  const { method, params } = msg as { method?: unknown; params?: { name?: unknown } };
  if (typeof method !== "string") return undefined;
  const tool = method === "tools/call" && typeof params?.name === "string" ? ` ${params.name}` : "";
  return (method + tool).slice(0, 80);
}

export function createHttpServer(sb: Switchboard, opts: HttpOptions): Server {
  const rpcs = new WeakMap<ServerResponse, string>();

  async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const token = bearerToken(req);
    if (!token || !tokensEqual(token, opts.token)) {
      res.setHeader("www-authenticate", 'Bearer realm="muse-switchboard"');
      throw new HttpError(401, "Invalid or missing bearer token");
    }
    if (req.method !== "POST") throw new HttpError(405, "This server is stateless; use POST");

    const body = await readJsonBody(req);
    const rpc = rpcOf(body);
    if (rpc) rpcs.set(res, rpc);
    // Stateless mode: a fresh server and transport per request keeps requests fully isolated.
    // A call from a fleet hub never fans out to this switchboard's own fleet (no A -> B -> A loops).
    const server = buildMcpServer(sb, opts.maxPromptChars, { fromHub: req.headers[HOP_HEADER] !== undefined });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://switchboard");
    if (url.pathname === "/health" && req.method === "GET") return sendJson(res, 200, { ok: true, version: VERSION, tasks: sb.tasks.stats() });
    if (url.pathname === "/mcp") return handleMcp(req, res);
    throw new HttpError(404, "Not found");
  }

  return createServer((req, res) => {
    const started = Date.now();
    res.on("finish", () => {
      // Tailscale Serve adds the caller's tailnet login; it is absent for local and Funnel requests.
      const peer = req.headers["tailscale-user-login"];
      log.info("request", {
        method: req.method,
        path: new URL(req.url ?? "/", "http://switchboard").pathname,
        status: res.statusCode,
        ms: Date.now() - started,
        rpc: rpcs.get(res),
        peer: typeof peer === "string" ? peer.slice(0, 200) : undefined,
      });
    });
    route(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        log.error("request failed after response started", { path: req.url, error: String(err) });
        res.end();
        return;
      }
      if (err instanceof HttpError) {
        if (err.status === 401) log.warn("rejected unauthenticated request", { path: req.url });
        sendJson(res, err.status, { error: err.message });
        return;
      }
      log.error("request failed", { path: req.url, error: err instanceof Error ? err.message : String(err) });
      sendJson(res, 500, { error: "Internal error" });
    });
  });
}
