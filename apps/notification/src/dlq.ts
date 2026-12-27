// Dead-letter tool for notification's consumer groups (see libs/shared/src/dlq-cli.ts):
//   docker compose exec notification node dist/apps/notification/src/dlq.js list | replay <group> --all | discard <group> <id>...
import { runDlqCli } from "@app/shared";
import { AppModule } from "./app.module";
import { NotificationConsumer } from "./notification.consumer";

void runDlqCli(AppModule, [NotificationConsumer]);
