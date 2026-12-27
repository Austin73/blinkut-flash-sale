import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  Param,
  Post,
} from "@nestjs/common";
import { ReservationService } from "./reservation.service";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Internal: called by Checkout before payment; the gateway never routes /internal/*.
// The user id comes in the body because Checkout is the caller, acting for that user.
@Controller("internal/reservations")
export class HoldController {
  constructor(private readonly reservations: ReservationService) {}

  @Post(":id/hold")
  @HttpCode(200)
  hold(@Param("id") id: string, @Body() body: unknown) {
    const { user_id } = (body ?? {}) as Record<string, unknown>;
    if (!UUID.test(id)) throw new BadRequestException("id must be a UUID");
    if (typeof user_id !== "string" || !user_id)
      throw new BadRequestException("user_id is required");
    return this.reservations.hold(id, user_id);
  }
}
