import { JsonLogger, keepAliveLonger, requestContext, serveMetrics } from "@app/shared";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { logger: new JsonLogger("payment-mock") });
  app.enableShutdownHooks(); // close the pg pool on SIGTERM from Docker
  app.use(requestContext()); // correlation context + one JSON access line per request
  keepAliveLonger(app.getHttpServer()); // see libs/shared/src/keep-alive.ts
  await serveMetrics("payment-mock", Number(process.env.METRICS_PORT ?? 9100)); // private port, scraped by Prometheus
  await app.listen(Number(process.env.PORT ?? 3000));
}
bootstrap();
