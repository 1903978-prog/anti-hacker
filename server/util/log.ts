import { randomUUID } from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";

/**
 * Request id and one structured JSON log line per request. No dependency, no external service.
 * A line holds only: time, request id, method, route PATTERN (never the raw path), status, ms.
 * Never headers, bodies, query strings, tokens or cookies. /health and static files are skipped.
 */
const ID_OK = /^[A-Za-z0-9-]{8,64}$/;

export type LogSink = (line: string) => void;

/** Accepts the caller's X-Request-Id only when it is a plain short token; otherwise makes a new one. */
export function requestIdFrom(incoming: unknown): string {
  return typeof incoming === "string" && ID_OK.test(incoming) ? incoming : randomUUID();
}

export function requestLogger(sink: LogSink = (l) => void process.stdout.write(l + "\n")): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const id = requestIdFrom(req.headers["x-request-id"]);
    res.setHeader("X-Request-Id", id);
    const start = process.hrtime.bigint();
    res.on("finish", () => {
      // Only a matched route pattern is logged; unmatched /api paths are "unmatched", other unmatched
      // requests (static files, health, scanners probing paths) are skipped to keep volume low.
      const pattern = typeof req.route?.path === "string" ? `${req.baseUrl}${req.route.path}` : null;
      const path = req.originalUrl.split("?")[0] ?? "";
      if (path === "/health" || path.startsWith("/health/")) return;
      if (!pattern && !path.startsWith("/api")) return;
      sink(
        JSON.stringify({
          t: new Date().toISOString(),
          id,
          method: req.method,
          route: pattern ?? "unmatched",
          status: res.statusCode,
          ms: Math.round(Number(process.hrtime.bigint() - start) / 1e5) / 10,
        }),
      );
    });
    next();
  };
}
