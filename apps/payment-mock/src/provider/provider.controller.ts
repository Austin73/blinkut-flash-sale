import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  Post,
} from "@nestjs/common";
import { ProviderService } from "./provider.service";

const ORDER_ID = /^[A-Za-z0-9-]{1,64}$/;

// The provider's public API. Like real providers it requires an Idempotency-Key;
// here it must be the order_id, so one order can only ever be charged once.
@Controller("v1")
export class ProviderController {
  constructor(private readonly provider: ProviderService) {}

  @Post("payments")
  @HttpCode(202)
  pay(
    @Headers("idempotency-key") key: string | undefined,
    @Body() body: unknown,
  ) {
    const { order_id, amount_paise } = (body ?? {}) as Record<string, unknown>;
    const orderId = this.orderId(key, order_id);
    if (
      typeof amount_paise !== "number" ||
      !Number.isInteger(amount_paise) ||
      amount_paise <= 0
    ) {
      throw new BadRequestException("amount_paise must be a positive integer");
    }
    return this.provider.pay(orderId, amount_paise);
  }

  @Post("refunds")
  @HttpCode(202)
  refund(
    @Headers("idempotency-key") key: string | undefined,
    @Body() body: unknown,
  ) {
    const { order_id } = (body ?? {}) as Record<string, unknown>;
    return this.provider.refund(this.orderId(key, order_id));
  }

  private orderId(key: string | undefined, orderId: unknown): string {
    if (typeof orderId !== "string" || !ORDER_ID.test(orderId))
      throw new BadRequestException("bad order_id");
    if (key !== orderId)
      throw new BadRequestException("Idempotency-Key must equal order_id");
    return orderId;
  }
}
