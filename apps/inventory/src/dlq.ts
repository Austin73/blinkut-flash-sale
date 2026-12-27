// Dead-letter tool for inventory's consumer groups (see libs/shared/src/dlq-cli.ts):
//   docker compose exec inventory node dist/apps/inventory/src/dlq.js list | replay <group> --all | discard <group> <id>...
import { runDlqCli } from "@app/shared";
import { AppModule } from "./app.module";
import { SagaConsumer } from "./saga/saga.consumer";

void runDlqCli(AppModule, [SagaConsumer]);
