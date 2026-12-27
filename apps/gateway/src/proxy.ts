import { INestApplication, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { randomUUID } from "crypto";
import { Agent, type ClientRequest, type IncomingMessage, type ServerResponse } from "http";
import { createProxyMiddleware } from "http-proxy-middleware";
import { authenticate } from "./auth";
import { rateLimit } from "./rate-limit";
import { REDIS, requestContext } from "@app/shared";

// One keep-alive pool shared by all routes.
const upstreamAgent = new Agent({ keepAlive: true, maxSockets: 256 });

// Path prefix -> env var holding the owning service's URL (see ARCHITECTURE.md).
const ROUTES: [prefix: string, targetEnv: string][] = [
  ["/api/stores", "CATALOG_URL"],
  ["/api/cart", "INVENTORY_URL"],
  ["/api/checkout", "CHECKOUT_URL"],
  ["/api/orders", "CHECKOUT_URL"],
  ["/api/payments", "CHECKOUT_URL"],
];

const CORRELATION = "x-correlation-id";
// Client input that is copied into every log line, event and outbox row:
// short and plain only, so it cannot forge log fields or bloat storage.
const VALID_ID = /^[A-Za-z0-9._-]{1,64}$/;
const TIMEOUT_CODE = "UPSTREAM_TIMEOUT";
const logger = new Logger("Proxy");

// Reuse the caller's correlation ID if it is valid, else start one; echo it back.
function correlationId(
  req: IncomingMessage,
  res: ServerResponse,
  next: () => void,
) {
  const given = req.headers[CORRELATION];
  const id =
    typeof given === "string" && VALID_ID.test(given) ? given : randomUUID();
  req.headers[CORRELATION] = id; // forwarded upstream with the other headers
  res.setHeader(CORRELATION, id);
  next();
}

// Refused or reset: the service is down (502). Too slow: 504.
function onError(
  err: Error & { code?: string },
  req: IncomingMessage,
  res: ServerResponse | unknown,
) {
  const status = err.code === TIMEOUT_CODE ? 504 : 502;
  logger.warn(
    `${req.method} ${req.url} -> ${status}: ${err.code ?? err.message}`,
  );
  const out = res as ServerResponse;
  if (!out.headersSent)
    out.writeHead(status, { "content-type": "application/json" });
  out.end(
    JSON.stringify({
      error: status === 504 ? "upstream_timeout" : "upstream_unavailable",
    }),
  );
}

// Call before app.init(), with the app created using { bodyParser: false }:
// a parsed body is consumed and could no longer be streamed upstream unchanged.
export function mountProxies(app: INestApplication) {
  const config = app.get(ConfigService);
  const timeoutMs = Number(config.get("PROXY_TIMEOUT_MS") ?? 5000);

  app.use(correlationId);
  app.use(requestContext()); // after correlationId: logs carry the validated ID
  app.use(authenticate(app.get(JwtService)));
  app.use(rateLimit(app.get(REDIS), app.get(ConfigService))); // per user, after auth
  for (const [prefix, targetEnv] of ROUTES) {
    app.use(
      createProxyMiddleware<IncomingMessage, ServerResponse>({
        target: config.getOrThrow<string>(targetEnv),
        // Without an agent, http-proxy sends "Connection: close" upstream and copies
        // the upstream's close back to the client: a new TCP connection per request
        // on both legs (found by the load test: the load generator ran out of ports).
        agent: upstreamAgent,
        // No mount path, so the upstream sees the full original path.
        pathFilter: (path) => path === prefix || path.startsWith(`${prefix}/`),
        on: {
          proxyReq: (proxyReq: ClientRequest) =>
            proxyReq.setTimeout(timeoutMs, () =>
              proxyReq.destroy(
                Object.assign(new Error("upstream timeout"), {
                  code: TIMEOUT_CODE,
                }),
              ),
            ),
          error: onError,
        },
      }),
    );
  }
}
