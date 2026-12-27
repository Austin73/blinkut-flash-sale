import { createHmac, timingSafeEqual } from "crypto";

// The brief's webhook signature: X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>.
// Signing the timestamp with the body lets the receiver reject replays of old webhooks.
export function signWebhook(
  secret: string,
  rawBody: string,
  t = Math.floor(Date.now() / 1000),
): string {
  const v1 = createHmac("sha256", secret)
    .update(`${t}.${rawBody}`)
    .digest("hex");
  return `t=${t},v1=${v1}`;
}

const HEADER = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/;

// True only for a signature made with `secret` over exactly these bytes, with a
// timestamp within `toleranceSeconds` of now (either way: old ones are replays).
// Constant-time compare: a plain === stops at the first differing character, and
// that timing difference can leak a valid signature byte by byte.
export function verifyWebhook(
  secret: string,
  header: string | undefined,
  rawBody: Buffer,
  toleranceSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  const match = HEADER.exec(header ?? "");
  if (!match) return false;
  const t = Number(match[1]);
  if (Math.abs(nowSeconds - t) > toleranceSeconds) return false;
  const expected = createHmac("sha256", secret)
    .update(`${t}.`)
    .update(rawBody)
    .digest();
  return timingSafeEqual(expected, Buffer.from(match[2], "hex")); // both 32 bytes
}
