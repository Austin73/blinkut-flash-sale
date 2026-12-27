// AI ops MCP server (stdio). Claude Code starts it from .mcp.json. stdout carries
// the protocol, so nothing else may print there.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createOpsServer } from "./server";

const server = createOpsServer({
  prometheusUrl: process.env.PROMETHEUS_URL ?? "http://localhost:9090",
  lokiUrl: process.env.LOKI_URL ?? "http://localhost:3100",
});
server.connect(new StdioServerTransport()).catch((err) => {
  process.stderr.write(`ops-mcp failed: ${err}\n`);
  process.exit(1);
});
