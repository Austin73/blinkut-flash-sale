// Dead-letter tool for catalog's consumer groups (see libs/shared/src/dlq-cli.ts):
//   docker compose exec catalog node dist/apps/catalog/src/dlq.js list | replay <group> --all | discard <group> <id>...
import { runDlqCli } from "@app/shared";
import { AppModule } from "./app.module";
import { StreamConsumer } from "./consumer/stream.consumer";

void runDlqCli(AppModule, [StreamConsumer]);
