import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ratehawkGuestOccupancySchema } from "./guest-search";

const selectionSchema = z.object({
  userId: z.string().uuid(),
  expiresAt: z.number().int(),
  hotelId: z.number().int(),
  hash: z.string().min(1).max(256),
  roomName: z.string().min(1).max(500),
  occupancy: ratehawkGuestOccupancySchema,
  amountCents: z.number().int().positive().max(2_500_000),
  stage: z.enum(["rate", "prebook"]),
});

type Selection = z.infer<typeof selectionSchema>;

function signature(contents: string) {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key?.startsWith("sk_test_")) throw new Error("RateHawk test checkout is unavailable.");
  return createHmac("sha256", key).update("ratehawk-guest-rate-v1:").update(contents).digest();
}

export function signRatehawkGuestRate(input: Omit<Selection, "expiresAt">) {
  const selection = selectionSchema.parse({ ...input, expiresAt: Date.now() + 15 * 60_000 });
  const payload = Buffer.from(JSON.stringify(selection)).toString("base64url");
  return payload + "." + signature(payload).toString("base64url");
}

export function readRatehawkGuestRate(token: string, userId: string, stage: Selection["stage"]) {
  const [payload, encoded, extra] = token.split(".");
  if (!payload || !encoded || extra || token.length > 4000) return null;
  try {
    const received = Buffer.from(encoded, "base64url");
    const expected = signature(payload);
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) return null;
    const result = selectionSchema.safeParse(JSON.parse(Buffer.from(payload, "base64url").toString()));
    if (!result.success || result.data.expiresAt <= Date.now()
      || result.data.userId !== userId || result.data.stage !== stage) return null;
    return result.data;
  } catch {
    return null;
  }
}
