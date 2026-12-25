import "server-only";

import { z } from "zod";
import { buildRatehawkAuthorization } from "./inventory-auth.server";
import type { InventorySandboxFetch } from "./inventory-sandbox-transport.server";
import {
  executeRatehawkProductionContentRequest,
  ratehawkContentEndpoints,
  requireRatehawkContentCredentials,
  type RatehawkContentEndpoint,
} from "./ratehawk-production-transport.server";

export const ratehawkSupplierId = z.number().int().min(1).max(9_999_999_999);
const filterValuesResponse = z.object({
  status: z.literal("ok"),
  data: z.object({
    country: z.array(z.object({ value: z.union([z.string(), ratehawkSupplierId]) })),
    language: z.array(z.object({ value: z.string() })),
  }),
});
const hotelIdsResponse = z.object({
  status: z.literal("ok"),
  data: z.object({ hids: z.array(ratehawkSupplierId) }),
});
const hotelContentResponse = z.object({
  status: z.literal("ok"),
  data: z.array(z.object({
    hid: ratehawkSupplierId,
    name: z.string().nullish(),
    region: z.object({ id: ratehawkSupplierId }).passthrough().nullish(),
    distance_center: z.number().nonnegative().nullish(),
    is_closed: z.boolean().nullish(),
    deleted: z.boolean().nullish(),
  }).passthrough()),
});

export function createRatehawkCatalogClient(options: {
  environment: Record<string, string | undefined>;
  reserveSlot: (keyId: string, endpoint: RatehawkContentEndpoint) => Promise<void>;
  fetcher?: InventorySandboxFetch;
}) {
  const credentials = requireRatehawkContentCredentials(options.environment);
  const headers = {
    Authorization: buildRatehawkAuthorization(credentials),
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  async function request(endpoint: RatehawkContentEndpoint, body?: object) {
    await options.reserveSlot(credentials.keyId, endpoint);
    return executeRatehawkProductionContentRequest(endpoint, {
      supplierId: "ratehawk",
      ...ratehawkContentEndpoints[endpoint],
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }, options);
  }

  return {
    async listHotelIds(countryId: number, watermark: string | null) {
      const filters = filterValuesResponse.parse(await request("filter_values")).data;
      if (!filters.country.some((country) => String(country.value) === String(countryId))
        || !filters.language.some((language) => language.value === "en")) {
        throw new Error("RateHawk did not return the configured market and language filters.");
      }
      // Round down to the API's second precision so boundary updates can be replayed.
      const updatedSince = watermark ? new Date(watermark).toISOString().slice(0, 19).replace("T", " ") : null;
      const result = hotelIdsResponse.parse(await request("hotel_ids_by_filter", {
        country: [countryId],
        ...(updatedSince ? { updated_since: updatedSince } : {}),
      }));
      const ids = [...new Set(result.data.hids)];
      if (!watermark && !ids.length) throw new Error("RateHawk returned an empty initial catalog.");
      return ids;
    },
    async fetchHotels(hids: number[]) {
      const { data } = hotelContentResponse.parse(await request("hotel_content_by_ids", { hids, language: "en" }));
      const returnedIds = new Set(data.map((hotel) => hotel.hid));
      if (returnedIds.size !== data.length || returnedIds.size !== hids.length
        || hids.some((id) => !returnedIds.has(id))) {
        throw new Error("RateHawk returned an incomplete or unexpected content batch.");
      }
      return data.map((hotel) => ({
        hotel_id: hotel.hid,
        region_id: hotel.region?.id ?? null,
        distance_to_center: hotel.distance_center ?? null,
        active: Boolean(hotel.name?.trim() && hotel.region && !hotel.is_closed && !hotel.deleted),
        content: hotel,
      }));
    },
  };
}
