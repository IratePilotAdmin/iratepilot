import "server-only";

import { z } from "zod";
import { buildRatehawkAuthorization } from "./inventory-auth.server";
import { buildRatehawkProductionHotelSearchRequest } from "./inventory-sandbox-request.server";
import type { InventorySandboxFetch } from "./inventory-sandbox-transport.server";
import {
  executeRatehawkProductionContentRequest,
  executeRatehawkProductionSmokeRequest,
  requireRatehawkProductionCredentials,
} from "./ratehawk-production-transport.server";

const supplierId = z.number().int().min(1).max(9_999_999_999);
const hotelIdsResponse = z.object({
  status: z.literal("ok"),
  data: z.object({ hids: z.array(supplierId) }),
});
const hotelContentResponse = z.object({
  status: z.literal("ok"),
  data: z.array(z.object({
    hid: supplierId,
    name: z.string().nullish(),
    region: z.object({ id: supplierId }).nullish(),
    distance_center: z.number().nonnegative().nullish(),
    is_closed: z.boolean().nullish(),
    deleted: z.boolean().nullish(),
  }).passthrough()),
});

export type RatehawkCatalogHotel = {
  hotelId: number;
  regionId: number | null;
  distanceToCenter: number | null;
  active: boolean;
  content: z.infer<typeof hotelContentResponse>["data"][number];
};

export async function syncRatehawkProductionCatalog(options: {
  environment: Record<string, string | undefined>;
  countryIds: number[];
  updatedSince?: Date;
  saveBatch: (hotels: RatehawkCatalogHotel[], observedAt: Date) => Promise<void>;
  saveWatermark: (watermark: Date) => Promise<void>;
  now?: () => Date;
  fetcher?: InventorySandboxFetch;
}) {
  const credentials = requireRatehawkProductionCredentials(options.environment);
  const countries = z.array(supplierId).min(1).parse(options.countryIds);
  const startedAt = (options.now ?? (() => new Date()))();
  // Round down to the endpoint's precision so updates in the boundary second can be replayed.
  const updatedSince = options.updatedSince?.toISOString().slice(0, 19).replace("T", " ");
  if (!Number.isFinite(startedAt.getTime()) || (options.updatedSince && options.updatedSince >= startedAt)) {
    throw new Error("Invalid RateHawk catalog import watermark.");
  }
  const headers = {
    Authorization: buildRatehawkAuthorization(credentials),
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  const request = (endpoint: "hotel_ids_by_filter" | "hotel_content_by_ids", body: object) =>
    executeRatehawkProductionContentRequest(endpoint, {
      supplierId: "ratehawk",
      url: "https://api.ratehawk.com/api/content/v1/" + endpoint + "/",
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }, options);

  const { data } = hotelIdsResponse.parse(await request("hotel_ids_by_filter", {
    country: [...new Set(countries)],
    ...(updatedSince ? { updated_since: updatedSince } : {}),
  }));
  const hotelIds = [...new Set(data.hids)];
  // Keep each response small enough for bounded transport even when room content is large.
  const batchSize = 25;
  for (let offset = 0; offset < hotelIds.length; offset += batchSize) {
    const batch = hotelIds.slice(offset, offset + batchSize);
    const response = hotelContentResponse.parse(await request("hotel_content_by_ids", {
      hids: batch,
      language: "en",
    }));
    const returnedIds = new Set(response.data.map((hotel) => hotel.hid));
    if (returnedIds.size !== response.data.length || returnedIds.size !== batch.length
      || batch.some((id) => !returnedIds.has(id))) {
      throw new Error("RateHawk returned an incomplete or unexpected content batch.");
    }
    await options.saveBatch(response.data.map((hotel) => ({
      hotelId: hotel.hid,
      regionId: hotel.region?.id ?? null,
      distanceToCenter: hotel.distance_center ?? null,
      active: Boolean(hotel.name?.trim() && hotel.region && !hotel.is_closed && !hotel.deleted),
      content: hotel,
    })), startedAt);
  }
  await options.saveWatermark(startedAt);
  return { count: hotelIds.length, watermark: startedAt };
}

/**
 * Rank the imported inventory for a city resolved to explicit ETG region IDs.
 * Pass only the selected batch to SERP after acquiring a shared per-key request slot.
 */
export function selectRatehawkCityHotelBatch(
  catalog: readonly Omit<RatehawkCatalogHotel, "content">[],
  regionIds: readonly number[],
  page: number,
) {
  const pageSize = 300;
  const offset = page * pageSize;
  if (!Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(offset + pageSize + 1)) {
    throw new Error("Invalid RateHawk city search page.");
  }
  const regions = new Set(regionIds);
  const ranked = catalog
    .filter((hotel) => hotel.active && hotel.regionId !== null && regions.has(hotel.regionId))
    .sort((a, b) => (a.distanceToCenter ?? Infinity) - (b.distanceToCenter ?? Infinity) || a.hotelId - b.hotelId);
  const ids = [...new Set(ranked.map((hotel) => hotel.hotelId))];
  return {
    hotelIds: ids.slice(offset, offset + pageSize),
    hasMore: ids.length > offset + pageSize,
  };
}

export async function searchRatehawkProductionCity(options: {
  environment: Record<string, string | undefined>;
  catalog: readonly Omit<RatehawkCatalogHotel, "content">[];
  regionIds: readonly number[];
  page: number;
  stay: {
    checkin: string;
    checkout: string;
    residency: string;
    currency: string;
    guests: { adults: number; children: number[] }[];
  };
  reserveSearchSlot: (keyId: string) => Promise<void>;
  fetcher?: InventorySandboxFetch;
}) {
  const credentials = requireRatehawkProductionCredentials(options.environment);
  const batch = selectRatehawkCityHotelBatch(options.catalog, options.regionIds, options.page);
  if (!batch.hotelIds.length) return { ...batch, response: null };

  await options.reserveSearchSlot(credentials.keyId);
  const response = await executeRatehawkProductionSmokeRequest(buildRatehawkProductionHotelSearchRequest({
    ...credentials,
    payload: { ...options.stay, language: "en", hids: batch.hotelIds },
  }), options);
  return { ...batch, response };
}
