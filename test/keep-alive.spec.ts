import { Agent, createServer, request, Server } from "http";
import { AddressInfo } from "net";
import { keepAliveLonger } from "@app/shared";

// A client that sleeps past the server's keep-alive timeout reuses a socket the
// server is closing: the next POST fails with "connection reset". The server must
// keep idle connections longer than its clients do.
describe("keepAliveLonger", () => {
  const get = (server: Server, agent: Agent) => new Promise<void>((resolve, reject) => {
    request({ port: (server.address() as AddressInfo).port, agent }, (res) => res.resume().on("end", resolve))
      .on("error", reject).end();
  });

  async function connectionsAfterIdle(tune: boolean): Promise<number> {
    let connections = 0;
    const server = createServer((_, res) => res.end("ok")).on("connection", () => connections++);
    if (tune) keepAliveLonger(server);
    await new Promise<void>((r) => server.listen(0, r));
    const agent = new Agent({ keepAlive: true });
    try {
      await get(server, agent);
      await new Promise((r) => setTimeout(r, 7000)); // past Node's default (5 s + 1 s buffer, measured: 6.0 s)
      await get(server, agent);
      return connections;
    } finally {
      agent.destroy();
      server.closeAllConnections();
      server.close();
    }
  }

  it("sets timeouts above common client idle times (65 s), headers timeout above that", () => {
    const server = keepAliveLonger(createServer());
    expect(server.keepAliveTimeout).toBe(65_000);
    expect(server.headersTimeout).toBeGreaterThan(server.keepAliveTimeout);
  });

  it("an idle keep-alive connection survives a 7 s pause (Node's default closes it)", async () => {
    expect(await connectionsAfterIdle(false)).toBe(2); // default: server closed it, a new one was needed
    expect(await connectionsAfterIdle(true)).toBe(1);
  }, 20_000);
});
