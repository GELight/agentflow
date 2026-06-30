import * as http from "http";
import type { AddressInfo } from "net";
import type { Duplex } from "stream";
import { randomBytes, timingSafeEqual } from "crypto";
import { WebSocket, WebSocketServer } from "ws";
import { AgentFlowEvent } from "../shared/protocol";

/** Custom header carrying the shared secret. Adapters may also use a Bearer
 * token or a `?token=` query parameter (handy for the WebSocket handshake). */
const TOKEN_HEADER = "x-agentflow-token";

/** Safety cap so a misbehaving adapter cannot stream an unbounded body. */
const MAX_BODY_BYTES = 1024 * 1024;

/** IPv4/IPv6 loopback forms we accept. We also bind to 127.0.0.1, so anything
 * else should never reach us — this is defence in depth. */
const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const EVENT_KINDS = new Set<AgentFlowEvent["kind"]>([
  "run.start",
  "agent.start",
  "agent.stop",
  "tool.use",
  "run.stop",
]);

export interface EventServerInfo {
  /** Actual bound port (resolved even when a random port was requested). */
  port: number;
  /** Shared secret required on every request. Never log this value. */
  token: string;
}

function isLoopback(remoteAddress: string | undefined): boolean {
  return remoteAddress != null && LOOPBACK_ADDRESSES.has(remoteAddress);
}

function isAddrInUse(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === "EADDRINUSE";
}

/** Constant-time string comparison to avoid leaking the token via timing. */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Validates the wire shape of an incoming event. The server is a network
 * boundary (even on loopback), so we never trust the payload blindly.
 */
function isAgentFlowEvent(value: unknown): value is AgentFlowEvent {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  if (
    typeof rec.kind !== "string" ||
    !EVENT_KINDS.has(rec.kind as AgentFlowEvent["kind"]) ||
    typeof rec.runId !== "string"
  ) {
    return false;
  }
  switch (rec.kind) {
    case "agent.start":
    case "agent.stop":
      return (
        typeof rec.agentId === "string" && typeof rec.instanceId === "string"
      );
    case "tool.use":
      return (
        typeof rec.agentId === "string" &&
        typeof rec.instanceId === "string" &&
        typeof rec.tool === "string"
      );
    case "run.start":
    case "run.stop":
      return true;
    default:
      return false;
  }
}

/**
 * Local, loopback-only HTTP + WebSocket server that ingests {@link AgentFlowEvent}s
 * from cooperating harness adapters (Claude Code hooks via `POST /event`, the
 * bundled MCP server via `POST` or a WebSocket frame). Every request must carry
 * the shared secret token and originate from `127.0.0.1`; anything else is
 * rejected. The server never reaches into model APIs — observability is purely
 * cooperative.
 */
export class EventServer {
  private httpServer: http.Server | undefined;
  private wss: WebSocketServer | undefined;
  private readonly secret: string;
  private boundPort = 0;

  constructor(private readonly onEvent: (event: AgentFlowEvent) => void) {
    this.secret = randomBytes(32).toString("hex");
  }

  get info(): EventServerInfo {
    return { port: this.boundPort, token: this.secret };
  }

  /**
   * Starts listening on the loopback interface. `preferredPort <= 0` (or the
   * `agentflow.eventServer.port` default of `0`) selects a random free port. If
   * a preferred port is busy, we fall back to a random port once.
   */
  async start(preferredPort: number): Promise<EventServerInfo> {
    if (this.httpServer) {
      return this.info;
    }
    try {
      return await this.listen(preferredPort > 0 ? preferredPort : 0);
    } catch (err) {
      if (preferredPort > 0 && isAddrInUse(err)) {
        return await this.listen(0);
      }
      throw err;
    }
  }

  private async listen(port: number): Promise<EventServerInfo> {
    const server = http.createServer((req, res) => this.handleHttp(req, res));
    const wss = new WebSocketServer({ noServer: true });
    wss.on("connection", (ws) => this.handleConnection(ws));
    server.on("upgrade", (req, socket, head) =>
      this.handleUpgrade(req, socket, head, wss),
    );

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => {
          server.removeListener("listening", onListening);
          reject(err);
        };
        const onListening = (): void => {
          server.removeListener("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        // Hard-code the loopback host so the socket is never world-reachable.
        server.listen(port, "127.0.0.1");
      });
    } catch (err) {
      wss.close();
      server.close();
      throw err;
    }

    const address = server.address() as AddressInfo | null;
    this.boundPort = address?.port ?? 0;
    this.httpServer = server;
    this.wss = wss;
    return this.info;
  }

  private handleHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    if (!isLoopback(req.socket.remoteAddress)) {
      res.writeHead(403).end();
      req.socket.destroy();
      return;
    }

    const url = req.url ?? "/";
    if (req.method === "GET" && url.startsWith("/health")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method !== "POST" || !url.startsWith("/event")) {
      res.writeHead(404).end();
      return;
    }

    if (!this.checkToken(req)) {
      res.writeHead(401).end();
      return;
    }

    this.readBody(req)
      .then((body) => {
        const event = this.parseEvent(body);
        if (!event) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "invalid event" }));
          return;
        }
        this.onEvent(event);
        res.writeHead(202, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      })
      .catch(() => {
        if (!res.headersSent) {
          res.writeHead(400).end();
        }
      });
  }

  private handleUpgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
    wss: WebSocketServer,
  ): void {
    if (!isLoopback(req.socket.remoteAddress) || !this.checkToken(req)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  }

  private handleConnection(ws: WebSocket): void {
    ws.on("message", (data: WebSocket.RawData) => {
      const event = this.parseEvent(data.toString());
      if (event) {
        this.onEvent(event);
      }
    });
  }

  private tokenFromReq(req: http.IncomingMessage): string | undefined {
    const fromHeader = firstHeader(req.headers[TOKEN_HEADER]);
    if (fromHeader) {
      return fromHeader;
    }
    const auth = firstHeader(req.headers.authorization);
    if (auth && auth.startsWith("Bearer ")) {
      return auth.slice("Bearer ".length);
    }
    try {
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      return parsed.searchParams.get("token") ?? undefined;
    } catch {
      return undefined;
    }
  }

  private checkToken(req: http.IncomingMessage): boolean {
    const provided = this.tokenFromReq(req);
    return provided != null && safeEqual(provided, this.secret);
  }

  private readBody(req: http.IncomingMessage): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(new Error("body too large"));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }

  private parseEvent(body: string): AgentFlowEvent | undefined {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return undefined;
    }
    if (!isAgentFlowEvent(parsed)) {
      return undefined;
    }
    // Normalise the timestamp at the boundary so downstream code can rely on it.
    const event = parsed as AgentFlowEvent;
    if (typeof event.ts !== "number" || !Number.isFinite(event.ts)) {
      event.ts = Date.now();
    }
    return event;
  }

  async dispose(): Promise<void> {
    const wss = this.wss;
    const server = this.httpServer;
    this.wss = undefined;
    this.httpServer = undefined;

    if (wss) {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    this.boundPort = 0;
  }
}
