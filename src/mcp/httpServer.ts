import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Switchboard } from "../service.js";
import { bearerToken, tokensEqual } from "../shared/auth.js";
import { HttpError, readJsonBody, sendJson } from "../shared/http.js";
import { log } from "../shared/logger.js";
import { VERSION } from "../shared/version.js";
import { HOP_HEADER } from "../fleet/fleet.js";
import { JOIN_PATH, type JoinHub } from "../fleet/join.js";
import { buildMcpServer } from "./tools.js";

export interface HttpOptions {
  token: string;
  maxPromptChars: number;
  /** Window for 401 logging: one summary warn per window, and at most rejectLogLines request lines. */
  rejectLogWindowMs?: number;
  rejectLogLines?: number;
  /** Origin hosts browsers may call from ("*.x" matches subdomains); defaultOrigins() when unset. */
  allowedOrigins?: string[];
  /** Lets the user's own machines join as workers; unset on a worker or with SWITCHBOARD_FLEET_JOIN=0. */
  join?: JoinHub;
  /** This switchboard works for a hub, so setup on another machine never picks it as one. */
  worker?: boolean;
}

/** Loopback plus this machine's tailnet, or any tailnet when its MagicDNS suffix is not known. */
export function defaultOrigins(tailnetSuffix: string | undefined): string[] {
  const suffix = tailnetSuffix?.replace(/\.$/, "").toLowerCase();
  return ["localhost", "127.0.0.1", "[::1]", suffix && /\.ts\.net$/.test(suffix) ? `*.${suffix}` : "*.ts.net"];
}

function originHost(origin: string): string | undefined {
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Browsers send Origin; only pages on allowed hosts may call. No Origin (Muse, curl) is allowed. */
export function originAllowed(origin: string | undefined, allowed: string[] = defaultOrigins(undefined)): boolean {
  if (origin === undefined) return true;
  const host = originHost(origin);
  if (!host) return false;
  return allowed.some((a) => (a.startsWith("*.") ? host.endsWith(a.slice(1)) : host === a));
}

/** Counts 401s per window so a flood cannot fill the log: capped request lines, one summary warn. */
class RejectLog {
  private count = 0;
  private suppressed = 0;
  private timer?: NodeJS.Timeout;

  constructor(private readonly windowMs: number, private readonly maxLines: number) {}

  /** Records a 401; returns whether its request line may be logged. */
  record(): boolean {
    if (!this.timer) this.timer = setTimeout(() => this.flush(), this.windowMs).unref();
    this.count++;
    if (this.count <= this.maxLines) return true;
    this.suppressed++;
    return false;
  }

  private flush(): void {
    log.warn("rejected unauthenticated requests", { count: this.count, suppressedLines: this.suppressed, windowMs: this.windowMs });
    this.count = 0;
    this.suppressed = 0;
    this.timer = undefined;
  }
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
  const rejectedOrigins = new WeakMap<ServerResponse, string>();
  const allowedOrigins = opts.allowedOrigins ?? defaultOrigins(undefined);
  const rejects = new RejectLog(opts.rejectLogWindowMs ?? 60_000, opts.rejectLogLines ?? 60);
  const authorized = (req: IncomingMessage) => {
    const token = bearerToken(req);
    return !!token && tokensEqual(token, opts.token);
  };

  async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!authorized(req)) {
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
    if (!originAllowed(req.headers.origin, allowedOrigins)) {
      rejectedOrigins.set(res, (originHost(req.headers.origin ?? "") ?? "(invalid)").slice(0, 100));
      throw new HttpError(403, "Origin not allowed");
    }
    const url = new URL(req.url ?? "/", "http://switchboard");
    if (url.pathname === "/health" && req.method === "GET") {
      // The version stays public: released updaters read it without a token to confirm an upgrade.
      const body = { ok: true, version: VERSION, ...(opts.worker ? { worker: true } : {}) };
      return sendJson(res, 200, authorized(req) ? { ...body, tasks: sb.tasks.stats() } : body);
    }
    if (url.pathname === "/mcp") return handleMcp(req, res);
    if (url.pathname === JOIN_PATH && opts.join) {
      if (req.method !== "POST") throw new HttpError(405, "Use POST");
      return sendJson(res, 200, await opts.join.handle(await readJsonBody(req)));
    }
    throw new HttpError(404, "Not found");
  }

  return createServer((req, res) => {
    const started = Date.now();
    // Only the path is ever logged: a query string could carry a token.
    let path = "/";
    try {
      path = new URL(req.url ?? "/", "http://switchboard").pathname.slice(0, 200);
    } catch {
      path = "(invalid)";
    }
    res.on("finish", () => {
      if (res.statusCode === 401 && !rejects.record()) return;
      // Tailscale Serve adds the caller's tailnet login, but any caller can send this header
      // (local, Funnel), so it is logged as a claim and never used for authorization.
      const claimedPeer = req.headers["tailscale-user-login"];
      log.info("request", {
        method: req.method,
        path,
        status: res.statusCode,
        ms: Date.now() - started,
        rpc: rpcs.get(res),
        claimedPeer: typeof claimedPeer === "string" ? claimedPeer.slice(0, 200) : undefined,
        rejectedOrigin: rejectedOrigins.get(res),
      });
    });
    route(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        log.error("request failed after response started", { path, error: String(err) });
        res.end();
        return;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message });
        return;
      }
      log.error("request failed", { path, error: err instanceof Error ? err.message : String(err) });
      sendJson(res, 500, { error: "Internal error" });
    });
  });
}
