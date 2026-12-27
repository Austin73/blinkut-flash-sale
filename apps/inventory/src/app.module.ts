import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { HealthModule, PostgresModule, RedisModule } from "@app/shared";
import { ReserveController } from "./reserve/reserve.controller";
import { ReservationService } from "./reserve/reservation.service";
import { ExpirySweeper } from "./reserve/expiry.sweeper";
import { ProductService } from "./products/product.service";
import { OutboxRelay } from "./outbox/outbox.relay";
import { HoldController } from "./reserve/hold.controller";
import { SagaConsumer } from "./saga/saga.consumer";
import { SoldOutFlags } from "./reserve/sold-out";
import { WaitingRoom } from "./reserve/waiting-room";
import { EvalSeedController } from "./eval/eval-seed.controller";

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PostgresModule,
    RedisModule,
    HealthModule.register({ postgres: true, redis: true }),
  ],
  controllers: [ReserveController, HoldController, EvalSeedController],
  providers: [ReservationService, ExpirySweeper, ProductService, OutboxRelay, SagaConsumer, SoldOutFlags, WaitingRoom],
})
export class AppModule {}
