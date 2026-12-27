import { JsonLogger, keepAliveLonger, requestContext } from "@app/shared";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";

async function bootstrap() {
  // rawBody: the webhook HMAC needs the exact bytes.
  const app = await NestFactory.create(AppModule, {
    rawBody: true,
    logger: new JsonLogger("checkout"),
  });
  app.enableShutdownHooks(); // close the pg pool on SIGTERM from Docker
  app.use(requestContext()); // correlation context + one JSON access line per request
  keepAliveLonger(app.getHttpServer()); // see libs/shared/src/keep-alive.ts
  await app.listen(Number(process.env.PORT ?? 3000));
}
bootstrap();
