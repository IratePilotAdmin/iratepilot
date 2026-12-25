import "server-only";

import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";
import { buildRatehawkProductionHotelSearchRequest } from "./inventory-sandbox-request.server";
import { ratehawkSupplierId } from "./ratehawk-production-catalog.server";
import { reserveRatehawkRequestSlot } from "./ratehawk-request-budget.server";
import {
  executeRatehawkProductionSmokeRequest,
  requireRatehawkProductionCredentials,
} from "./ratehawk-production-transport.server";

const cityRows = z.array(z.object({ hotel_id: ratehawkSupplierId })).max(301);

export async function searchRatehawkProductionCity(options: {
  environment: Record<string, string | undefined>;
  destination: string;
  page: number;
  stay: {
    checkin: string;
    checkout: string;
    residency: string;
    currency: string;
    guests: { adults: number; children: number[] }[];
  };
}) {
  if (options.environment.HOTEL_INVENTORY_RATEHAWK_LIVE_SEARCH_ENABLED !== "true") {
    throw new Error("RateHawk live search is disabled.");
  }
  const credentials = requireRatehawkProductionCredentials(options.environment);
  const destination = options.destination.trim().replace(/\s+/g, " ").toLowerCase();
  const pageSize = 300;
  const offset = options.page * pageSize;
  if (!destination || destination.length > 200 || !Number.isInteger(options.page) || offset < 0 || offset > 2_147_483_346) {
    throw new Error("Invalid RateHawk city search.");
  }
  const { data, error } = await createAdminClient().rpc("ratehawk_city_hotel_ids", {
    p_destination: destination,
    p_offset: offset,
  });
  const candidates = cityRows.safeParse(data);
  if (error || !candidates.success) throw new Error("Could not read the RateHawk city catalog.");
  const hotelIds = candidates.data.slice(0, pageSize).map((hotel) => hotel.hotel_id);
  if (!hotelIds.length) return { hotelIds, hasMore: false, response: null };

  await reserveRatehawkRequestSlot(credentials.keyId, "city_serp");
  const response = await executeRatehawkProductionSmokeRequest(buildRatehawkProductionHotelSearchRequest({
    ...credentials,
    payload: { ...options.stay, language: "en", hids: hotelIds },
  }), options);
  return { hotelIds, hasMore: candidates.data.length > pageSize, response };
}
