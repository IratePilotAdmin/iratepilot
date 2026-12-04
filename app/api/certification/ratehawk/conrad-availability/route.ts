import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/require-user";
import { isRatehawkCertificationReviewer } from "@/lib/ratehawk/certification-review-access";
import { checkConradCertificationRate } from "@/services/hotel-suppliers/ratehawk-certification-runner.server";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store" };

export async function GET(request: Request) {
  const auth = await requireUser(request);
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status, headers });
  if (!isRatehawkCertificationReviewer(auth.user.email)) {
    return NextResponse.json({ error: "Certification review access is unavailable." }, { status: 404, headers });
  }
  try {
    const availability = await checkConradCertificationRate(process.env);
    return NextResponse.json(availability, { headers });
  } catch {
    return NextResponse.json({ error: "RateHawk could not complete the Conrad availability search." }, {
      status: 502,
      headers,
    });
  }
}
