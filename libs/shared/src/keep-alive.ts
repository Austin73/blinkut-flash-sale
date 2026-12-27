import type { Server } from "http";

// Node closes idle keep-alive connections after 5 s; clients (browsers, load
// balancers, k6, our gateway's agent) keep them much longer. A client sending on
// a socket the server is closing gets "connection reset", and a POST is not
// retried. So the server must keep idle connections longer than its clients:
// 65 s is the usual value (above common 60 s load-balancer idle timeouts).
// headersTimeout must be above it, or Node drops slow-but-valid requests.
export function keepAliveLonger<T extends Server>(server: T): T {
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  return server;
}
