import { NextResponse } from "next/server";
import { z } from "zod";
import { requireRole } from "@/lib/auth/require-role";
import { searchRatehawkProductionCity } from "@/services/hotel-suppliers/ratehawk-production-city-search.server";
import { RatehawkProductionTransportError } from "@/services/hotel-suppliers/ratehawk-production-transport.server";

export const dynamic = "force-dynamic";
const input = z.object({
  destination: z.string().trim().min(1).max(200),
  page: z.number().int().nonnegative().default(0),
  checkin: z.iso.date(),
  checkout: z.iso.date(),
  residency: z.string().regex(/^[a-z]{2}$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  guests: z.array(z.object({
    adults: z.number().int().min(1).max(6),
    children: z.array(z.number().int().min(0).max(17)).max(4),
  })).min(1).max(9),
}).refine((stay) => stay.checkout > stay.checkin);
const supplierResponse = z.object({
  status: z.literal("ok"),
  data: z.object({ hotels: z.array(z.object({ rates: z.array(z.unknown()) })) }),
});

export async function POST(request: Request) {
  const auth = await requireRole(["admin"]);
  if ("error" in auth) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (process.env.HOTEL_INVENTORY_RATEHAWK_LIVE_SEARCH_ENABLED !== "true") {
    return NextResponse.json({ error: "RateHawk live search is disabled." }, { status: 409 });
  }
  const result = input.safeParse(await request.json().catch(() => null));
  if (!result.success) return NextResponse.json({ error: "Invalid RateHawk search." }, { status: 400 });

  const { destination, page, ...stay } = result.data;
  try {
    const { hotelIds, hasMore, response } = await searchRatehawkProductionCity({
      environment: process.env, destination, page, stay,
    });
    const hotels = response === null ? [] : supplierResponse.parse(response).data.hotels;
    return NextResponse.json({
      candidates: hotelIds.length,
      hotels: hotels.length,
      rates: hotels.reduce((count, hotel) => count + hotel.rates.length, 0),
      hasMore,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const gated = error instanceof RatehawkProductionTransportError
      && ["certification_not_approved", "credentials_not_ready"].includes(error.code);
    return NextResponse.json({ error: "RateHawk availability is unavailable." }, { status: gated ? 409 : 502 });
  }
}
