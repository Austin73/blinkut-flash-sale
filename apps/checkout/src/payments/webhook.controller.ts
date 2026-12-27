import {
  BadRequestException, Controller, Headers, HttpCode, Post, Req, UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { verifyWebhook } from "@app/shared";
import { randomUUID } from "crypto";
import type { IncomingMessage } from "http";
import { ProviderEvent, WebhookService } from "./webhook.service";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The provider's callback. No JWT: the HMAC signature proves the sender.
// 2xx tells the provider to stop retrying; anything else makes it retry.
@Controller("api/payments")
export class WebhookController {
  private readonly secret: string;

  constructor(private readonly webhooks: WebhookService, config: ConfigService) {
    this.secret = config.getOrThrow("PAYMENT_WEBHOOK_SECRET");
  }

  @Post("webhook")
  @HttpCode(200)
  async webhook(
    @Req() req: IncomingMessage & { rawBody?: Buffer },
    @Headers("x-signature") signature: string | undefined,
    @Headers("x-correlation-id") correlationId: string | undefined,
  ) {
    // The exact bytes received (main.ts: rawBody: true), never re-serialised JSON.
    const raw = req.rawBody;
    if (!raw || !verifyWebhook(this.secret, signature, raw)) throw new UnauthorizedException("bad signature");
    let e: ProviderEvent;
    try {
      e = JSON.parse(raw.toString("utf8")); // parse what was verified
    } catch {
      throw new BadRequestException("body is not JSON");
    }
    if (typeof e?.event_id !== "string" || !e.event_id || e.event_id.length > 128 ||
        typeof e.type !== "string" || typeof e.order_id !== "string" || !UUID.test(e.order_id)) {
      throw new BadRequestException("event_id, type and order_id (UUID) are required");
    }
    await this.webhooks.apply(e, correlationId || `webhook-${randomUUID()}`);
    return { received: true };
  }
}
