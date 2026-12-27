import { JsonLogger, keepAliveLonger, serveMetrics } from "@app/shared";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";
import { mountProxies } from "./proxy";

async function bootstrap() {
  // bodyParser off: bodies are streamed upstream untouched (webhook HMAC).
  const app = await NestFactory.create(AppModule, { bodyParser: false, logger: new JsonLogger("gateway") });
  app.enableShutdownHooks(); // close the Redis client on SIGTERM from Docker
  mountProxies(app);
  keepAliveLonger(app.getHttpServer()); // see libs/shared/src/keep-alive.ts
  await serveMetrics("gateway", Number(process.env.METRICS_PORT ?? 9100)); // private port, scraped by Prometheus
  await app.listen(Number(process.env.PORT ?? 3000));
}
bootstrap();
