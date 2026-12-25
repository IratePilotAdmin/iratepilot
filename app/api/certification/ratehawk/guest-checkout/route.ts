import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/auth/require-user";
import { isRatehawkCertificationReviewer } from "@/lib/ratehawk/certification-review-access";
import { ratehawkGuestOccupancySchema } from "@/lib/ratehawk/guest-search";
import { readRatehawkGuestRate } from "@/lib/ratehawk/guest-rate-token.server";
import { getStripe } from "@/lib/stripe";
import {
  buildRatehawkSandboxBookingCancelRequest,
  buildRatehawkSandboxBookingStatusRequest,
} from "@/services/hotel-suppliers/inventory-sandbox-request.server";
import { executeInventorySandboxRequest } from "@/services/hotel-suppliers/inventory-sandbox-transport.server";
import {
  classifyRatehawkBookingStatusResponse,
  parseRatehawkCancellationResponse,
} from "@/services/hotel-suppliers/ratehawk-booking-response.server";
import { runRatehawkCertificationScenario } from "@/services/hotel-suppliers/ratehawk-certification-runner.server";

export const maxDuration = 240;

const paymentId = z.string().regex(/^pi_[a-z0-9_]+$/i).max(255);
const name = z.string().trim().min(1).max(60).regex(/^[\p{L}\p{M} .'-]+$/u);
const guest = z.object({ firstName: name, lastName: name });
const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("payment"), selection: z.string().max(4000) }),
  z.object({ action: z.literal("book"), paymentIntentId: paymentId, guests: z.array(z.array(guest).min(1).max(10)).min(1).max(2) }),
  z.object({ action: z.literal("status"), paymentIntentId: paymentId }),
  z.object({ action: z.literal("cancel"), paymentIntentId: paymentId }),
]);

function response(body: object, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function testCredentials() {
  const keyId = process.env.HOTEL_INVENTORY_RATEHAWK_KEY_ID?.trim();
  const apiKey = process.env.HOTEL_INVENTORY_RATEHAWK_API_KEY?.trim();
  if (!keyId || !apiKey) throw new Error("Test inventory unavailable.");
  return { keyId, apiKey };
}

export async function POST(request: Request) {
  const auth = await requireUser(request);
  if ("error" in auth) return response({ error: auth.error }, auth.status);
  if (!isRatehawkCertificationReviewer(auth.user.email)) {
    return response({ error: "Certification review access is unavailable." }, 404);
  }
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return response({ error: "Check the test checkout details." }, 400);
  const input = parsed.data;
  const stripe = getStripe();

  try {
    if (input.action === "payment") {
      const selection = readRatehawkGuestRate(input.selection, auth.user.id, "prebook");
      if (!selection) return response({ error: "This quote expired. Select the rate again." }, 409);
      const key = createHash("sha256").update(input.selection).digest("hex");
      const intent = await stripe.paymentIntents.create({
        amount: selection.amountCents,
        currency: "usd",
        payment_method_types: ["card"],
        description: "RateHawk guest booking certification test",
        metadata: {
          mode: "ratehawk_guest_review",
          userId: auth.user.id,
          prebookHash: selection.hash,
          occupancy: JSON.stringify(selection.occupancy),
          expiresAt: String(selection.expiresAt),
        },
      }, { idempotencyKey: "ratehawk-guest-review-" + key });
      if (intent.livemode || !intent.client_secret) return response({ error: "Stripe test checkout is unavailable." }, 503);
      return response({ clientSecret: intent.client_secret, paymentIntentId: intent.id });
    }

    const intent = await stripe.paymentIntents.retrieve(input.paymentIntentId);
    if (intent.livemode || intent.status !== "succeeded" || intent.currency !== "usd"
      || intent.metadata.userId !== auth.user.id || intent.metadata.mode !== "ratehawk_guest_review") {
      return response({ error: "A completed test payment for this booking is required." }, 409);
    }
    const orderId = intent.metadata.ratehawkOrderId;
    let confirmedAt = Number(intent.metadata.confirmedAt) || 0;

    if (input.action === "cancel") {
      if (!orderId || !confirmedAt) return response({ error: "Only a confirmed reservation can be cancelled." }, 409);
      if (Date.now() < confirmedAt + 30_000) {
        return response({ error: "RateHawk requires a 30-second wait after confirmation before cancellation." }, 409);
      }
      if (intent.metadata.cancelled !== "true") {
        const cancellation = parseRatehawkCancellationResponse(await executeInventorySandboxRequest(
          buildRatehawkSandboxBookingCancelRequest({ ...testCredentials(), partnerOrderId: orderId }),
          { environment: process.env },
        ));
        if (!cancellation.cancelled) return response({ error: "RateHawk has not confirmed cancellation." }, 409);
        await stripe.paymentIntents.update(intent.id, { metadata: { cancelled: "true" } });
      }
      const refund = await stripe.refunds.create({ payment_intent: intent.id }, { idempotencyKey: "ratehawk-guest-cancel-" + intent.id });
      return response({ status: "cancelled", partnerOrderId: orderId, refundStatus: refund.status });
    }

    if (intent.metadata.cancelled === "true") {
      return response({ status: "cancelled", partnerOrderId: orderId });
    }
    if (confirmedAt) return response({ status: "confirmed", partnerOrderId: orderId, confirmedAt });

    if (orderId) {
      const result = classifyRatehawkBookingStatusResponse(await executeInventorySandboxRequest(
        buildRatehawkSandboxBookingStatusRequest({ ...testCredentials(), partnerOrderId: orderId }),
        { environment: process.env },
      ));
      if (result.status === "confirmed") {
        confirmedAt = Date.now();
        await stripe.paymentIntents.update(intent.id, { metadata: { confirmedAt: String(confirmedAt) } });
      }
      return response({ status: result.status, partnerOrderId: orderId, confirmedAt });
    }
    if (input.action === "status") return response({ status: "processing" });

    const occupancy = ratehawkGuestOccupancySchema.parse(JSON.parse(intent.metadata.occupancy));
    if (input.guests.length !== occupancy.rooms.length
      || occupancy.rooms.some((room, index) => input.guests[index]?.length !== room.adults + room.children.length)) {
      return response({ error: "Enter traveler names for each room." }, 400);
    }
    if (Number(intent.metadata.expiresAt) <= Date.now()) {
      await stripe.refunds.create({ payment_intent: intent.id }, { idempotencyKey: "ratehawk-guest-expiry-" + intent.id });
      return response({ error: "The supplier quote expired. The test payment was refunded." }, 409);
    }
    const userIp = request.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim() ?? "";
    let allocatedOrder: string | undefined;
    try {
      const result = await runRatehawkCertificationScenario({
        environment: process.env,
        scenarioId: "multiroom",
        operationId: intent.id,
        guestBooking: {
          prebookHash: intent.metadata.prebookHash,
          amountCents: intent.amount,
          userIp: isIP(userIp) ? userIp : "203.0.113.10",
          rooms: occupancy.rooms.map((room, roomIndex) => ({
            guests: input.guests[roomIndex].map((traveler, index) =>
              index < room.adults ? traveler : {
                ...traveler, isChild: true, age: room.children[index - room.adults],
              }),
          })),
        },
        onPartnerOrderId: async (id) => {
          allocatedOrder = id;
          await stripe.paymentIntents.update(intent.id, { metadata: { ratehawkOrderId: id } });
        },
      });
      if (result.finalStatus === "confirmed") {
        confirmedAt = Date.now();
        await stripe.paymentIntents.update(intent.id, { metadata: { confirmedAt: String(confirmedAt) } });
      }
      return response({
        status: result.finalStatus === "timed_out" ? "processing" : result.finalStatus,
        partnerOrderId: result.partnerOrderId,
        confirmedAt,
      });
    } catch {
      if (allocatedOrder) return response({ status: "processing", partnerOrderId: allocatedOrder });
      return response({ error: "RateHawk did not confirm the test reservation." }, 409);
    }
  } catch {
    return response({ error: "This test checkout action couldn’t be completed. Check the booking status before trying again." }, 502);
  }
}
