import { JwtService } from "@nestjs/jwt";
import type { IncomingMessage, ServerResponse } from "http";

// Routes that act for a user. Everything else is public or has its own check
// (payment webhook: HMAC signature; eval hook: EVAL_HOOKS flag).
const PROTECTED = ["/api/cart", "/api/checkout", "/api/orders"];
const USER = "x-user-id";
const VALID_SUB = /^[A-Za-z0-9._:-]{1,64}$/; // it ends up in logs and rows, like correlation IDs

const isProtected = (path: string) =>
  PROTECTED.some((p) => path === p || path.startsWith(`${p}/`));

// Verifies the JWT once, at the only public entry point, and tells services who
// the user is via X-User-Id. Algorithm (HS256 only), expiry and the 30 s clock
// tolerance come from JwtModule's verifyOptions.
export function authenticate(jwt: JwtService) {
  return (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    // Only the gateway may say who the user is: drop whatever the client sent.
    delete req.headers[USER];
    const header = req.headers.authorization;
    delete req.headers.authorization; // services never see the token
    if (!isProtected((req.url ?? "").split("?")[0])) return next();

    try {
      const match = /^Bearer (\S+)$/.exec(header ?? "");
      if (!match) throw new Error("missing bearer token");
      const claims = jwt.verify<{ sub?: unknown }>(match[1]);
      if (typeof claims.sub !== "string" || !VALID_SUB.test(claims.sub)) {
        throw new Error("invalid sub claim");
      }
      req.headers[USER] = claims.sub;
    } catch {
      res.writeHead(401, {
        "content-type": "application/json",
        "www-authenticate": "Bearer",
      });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    next();
  };
}
