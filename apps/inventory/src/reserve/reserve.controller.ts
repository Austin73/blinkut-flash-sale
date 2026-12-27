import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  Post,
  Res,
  UnauthorizedException,
} from "@nestjs/common";
import { randomUUID } from "crypto";
import type { ServerResponse as Response } from "http";
import { ReservationService } from "./reservation.service";
import { TooManyRequests } from "./too-many";

const MAX_QTY = 10; // stops one buyer taking a whole flash batch

function parseBody(body: unknown) {
  const { store_id, product_id, qty } = (body ?? {}) as Record<string, unknown>;
  if (
    typeof store_id !== "string" ||
    !store_id ||
    typeof product_id !== "string" ||
    !product_id
  ) {
    throw new BadRequestException(
      "store_id and product_id must be non-empty strings",
    );
  }
  if (
    typeof qty !== "number" ||
    !Number.isInteger(qty) ||
    qty < 1 ||
    qty > MAX_QTY
  ) {
    throw new BadRequestException(
      `qty must be an integer from 1 to ${MAX_QTY}`,
    );
  }
  return { storeId: store_id, productId: product_id, qty };
}

@Controller("api/cart")
export class ReserveController {
  constructor(private readonly reservations: ReservationService) {}

  @Post("reserve") // 201 Created by default for POST
  async reserve(
    @Headers("x-user-id") userId: string | undefined,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    // Set by the gateway after it checks the JWT (auth step); only the gateway is public.
    if (!userId) throw new UnauthorizedException("missing X-User-Id");
    const input = parseBody(body);
    const reservationId = await this.reservations
      .reserve({ ...input, userId, correlationId: correlationId || randomUUID() })
      .catch((err) => {
        if (err instanceof TooManyRequests) res.setHeader("Retry-After", String(err.retryAfterSec));
        throw err;
      });
    return { reservation_id: reservationId };
  }
}
