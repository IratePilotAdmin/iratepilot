import { NextResponse } from "next/server";
import { runRatehawkCatalogImport } from "@/services/hotel-suppliers/ratehawk-catalog-import.server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (process.env.HOTEL_INVENTORY_RATEHAWK_CONTENT_AUTHORIZED?.trim().toLowerCase() !== "true") {
    return NextResponse.json({ status: "awaiting_content_authorization" });
  }
  try {
    const markets = await runRatehawkCatalogImport(process.env);
    return NextResponse.json({ markets }, { status: markets.some((market) => market.status === "failed") ? 502 : 200 });
  } catch {
    return NextResponse.json({ error: "RateHawk catalog import could not start." }, { status: 503 });
  }
}
