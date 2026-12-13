import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { WatchSession } from "./session";
import type { WatchEvent } from "./types";

/**
 * The watch bridge: a read-only local HTTP surface the existing browser
 * workspace subscribes to.
 *
 * It binds to 127.0.0.1 only, serves no source and accepts no writes. Edits go
 * through `watch.sync` on the CLI or SDK side, so a browser cannot silently
 * overwrite the watched file. Cross-origin requests are answered only for
 * loopback origins, which is what a locally running Next.js workspace uses.
 */

export interface WatchBridge {
  url: string;
  port: number;
  close(): Promise<void>;
}

export interface WatchBridgeOptions {
  session: WatchSession;
  port?: number;
  /** Extra origins, for a workspace served from a non-loopback host. */
  allowedOrigins?: string[];
}

const LOOPBACK = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

function originAllowed(origin: string | undefined, extra: string[]): boolean {
  if (!origin) return false;
  return LOOPBACK.test(origin) || extra.includes(origin);
}

function corsHeaders(origin: string | undefined, extra: string[]): Record<string, string> {
  const allowed = originAllowed(origin, extra);
  return {
    ...(allowed ? { "access-control-allow-origin": origin as string, vary: "origin" } : {}),
    "access-control-allow-methods": "GET, OPTIONS",
    "access-control-allow-headers": "content-type",
    "cache-control": "no-store",
  };
}

export async function startWatchBridge(options: WatchBridgeOptions): Promise<WatchBridge> {
  const { session } = options;
  const extra = options.allowedOrigins ?? [];
  const sockets = new Set<import("node:net").Socket>();
  const clients = new Set<http.ServerResponse>();

  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const headers = corsHeaders(request.headers.origin, extra);

    if (request.method === "OPTIONS") {
      response.writeHead(204, headers);
      response.end();
      return;
    }
    if (request.method !== "GET") {
      response.writeHead(405, { ...headers, allow: "GET, OPTIONS" });
      response.end(JSON.stringify({ error: "The watch bridge is read-only." }));
      return;
    }

    if (url.pathname === "/health") {
      response.writeHead(200, { ...headers, "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, sessionId: session.sessionId }));
      return;
    }

    if (url.pathname === "/state") {
      response.writeHead(200, { ...headers, "content-type": "application/json" });
      response.end(JSON.stringify(session.getState()));
      return;
    }

    if (url.pathname === "/events") {
      response.writeHead(200, {
        ...headers,
        "content-type": "text/event-stream",
        connection: "keep-alive",
      });
      response.write(": connected\n\n");
      const send = (event: WatchEvent): void => {
        response.write("event: " + event.type + "\n");
        response.write("data: " + JSON.stringify(event) + "\n\n");
      };
      send({
        type: "ready",
        sessionId: session.sessionId,
        generation: session.getState().generation,
        timestamp: new Date().toISOString(),
        message: "Bridge connected.",
        state: session.getState(),
      });
      const unsubscribe = session.on(send);
      const heartbeat = setInterval(() => response.write(": ping\n\n"), 15_000);
      clients.add(response);
      request.on("close", () => {
        clearInterval(heartbeat);
        unsubscribe();
        clients.delete(response);
      });
      return;
    }

    const artifact = /^\/artifacts\/(current\.(?:stl|png))$/.exec(url.pathname);
    if (artifact) {
      const target = url.pathname.endsWith(".stl")
        ? session.getState().lastValid?.stlPath
        : session.getState().lastValid?.pngPath;
      if (!target) {
        response.writeHead(404, { ...headers, "content-type": "application/json" });
        response.end(JSON.stringify({ error: "No valid geometry has been published yet." }));
        return;
      }
      void fs
        .readFile(target)
        .then((buffer) => {
          response.writeHead(200, {
            ...headers,
            "content-type": target.endsWith(".png") ? "image/png" : "model/stl",
            "content-length": String(buffer.length),
          });
          response.end(buffer);
        })
        .catch(() => {
          response.writeHead(404, { ...headers, "content-type": "application/json" });
          response.end(JSON.stringify({ error: "The published artifact is no longer readable." }));
        });
      return;
    }

    response.writeHead(404, { ...headers, "content-type": "application/json" });
    response.end(JSON.stringify({ error: "Unknown path.", paths: ["/state", "/events", "/artifacts/current.stl", "/artifacts/current.png", "/health"] }));
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;

  return {
    url: "http://127.0.0.1:" + port,
    port,
    close: async () => {
      for (const client of clients) client.end();
      clients.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
        sockets.clear();
      });
    },
  };
}
