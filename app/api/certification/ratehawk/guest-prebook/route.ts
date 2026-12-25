import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/auth/require-user";
import { isRatehawkCertificationReviewer } from "@/lib/ratehawk/certification-review-access";
import { readRatehawkGuestRate, signRatehawkGuestRate } from "@/lib/ratehawk/guest-rate-token.server";
import { prebookRatehawkGuestRate } from "@/services/hotel-suppliers/ratehawk-guest-rates.server";

export const maxDuration = 75;

const schema = z.object({ selection: z.string().max(4000) });

export async function POST(request: Request) {
  const auth = await requireUser(request);
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (!isRatehawkCertificationReviewer(auth.user.email)) {
    return NextResponse.json({ error: "Certification review access is unavailable." }, { status: 404 });
  }
  const parsed = schema.safeParse(await request.json().catch(() => null));
  const selection = parsed.success ? readRatehawkGuestRate(parsed.data.selection, auth.user.id, "rate") : null;
  if (!selection) return NextResponse.json({ error: "This rate expired. Search for it again." }, { status: 400 });
  try {
    const { prebookHash, priceChanged, quote, expiresAt } = await prebookRatehawkGuestRate(
      selection.hash, auth.user.id, selection.lookupId,
    );
    const amountCents = Math.round(quote.amount * 100);
    const updated = signRatehawkGuestRate({ ...selection, stage: "prebook", hash: prebookHash, amountCents, expiresAt });
    return NextResponse.json({
      selection: updated,
      quote,
      expiresAt,
      priceChanged: priceChanged || amountCents !== selection.amountCents,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "This rate could not be confirmed. Choose another rate or search again." }, { status: 409 });
  }
}
