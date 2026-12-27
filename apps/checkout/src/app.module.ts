import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { HealthModule, PostgresModule, RedisModule } from "@app/shared";
import { CheckoutRelay } from "./outbox/checkout.relay";
import { CheckoutController } from "./checkout/checkout.controller";
import { OrdersController } from "./checkout/orders.controller";
import { CheckoutService } from "./checkout/checkout.service";
import { PaymentRequester } from "./payments/payment.requester";
import { WebhookController } from "./payments/webhook.controller";
import { WebhookService } from "./payments/webhook.service";
import { RefundRequester } from "./payments/refund.requester";
import { SagaResultConsumer } from "./saga/saga-result.consumer";
import { PaymentTimeoutSweeper } from "./saga/payment-timeout.sweeper";
import { OrderMetrics } from "./metrics/order-metrics";

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PostgresModule,
    RedisModule,
    HealthModule.register({ postgres: true, redis: true }),
  ],
  controllers: [CheckoutController, WebhookController, OrdersController],
  providers: [CheckoutService, CheckoutRelay, PaymentRequester, WebhookService, SagaResultConsumer, RefundRequester, PaymentTimeoutSweeper, OrderMetrics],
})
export class AppModule {}
