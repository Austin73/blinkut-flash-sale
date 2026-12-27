import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  Post,
  UnauthorizedException,
} from "@nestjs/common";
import { randomUUID } from "crypto";
import { CheckoutService } from "./checkout.service";

const KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Controller("api/checkout")
export class CheckoutController {
  constructor(private readonly checkouts: CheckoutService) {}

  @Post() // 201; a replay returns the identical stored body, also 201
  checkout(
    @Headers("x-user-id") userId: string | undefined,
    @Headers("idempotency-key") key: string | undefined,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Body() body: unknown,
  ) {
    if (!userId) throw new UnauthorizedException("missing X-User-Id"); // set by the gateway
    if (!key || !KEY.test(key)) {
      throw new BadRequestException(
        "Idempotency-Key required: 1-128 of A-Z a-z 0-9 . _ : -",
      );
    }
    const { reservation_id } = (body ?? {}) as Record<string, unknown>;
    if (typeof reservation_id !== "string" || !UUID.test(reservation_id)) {
      throw new BadRequestException("reservation_id must be a UUID");
    }
    return this.checkouts.checkout(
      userId,
      key,
      reservation_id,
      correlationId || randomUUID(),
    );
  }
}
