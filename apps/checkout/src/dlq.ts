// Dead-letter tool for checkout's consumer groups (see libs/shared/src/dlq-cli.ts):
//   docker compose exec checkout node dist/apps/checkout/src/dlq.js list | replay <group> --all | discard <group> <id>...
import { runDlqCli } from "@app/shared";
import { AppModule } from "./app.module";
import { PaymentRequester } from "./payments/payment.requester";
import { RefundRequester } from "./payments/refund.requester";
import { SagaResultConsumer } from "./saga/saga-result.consumer";

void runDlqCli(AppModule, [SagaResultConsumer, PaymentRequester, RefundRequester]);
