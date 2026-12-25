import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  searchRatehawkProductionCity,
  selectRatehawkCityHotelBatch,
  syncRatehawkProductionCatalog,
} from "../services/hotel-suppliers/ratehawk-production-catalog.server";

const environment = {
  HOTEL_INVENTORY_RATEHAWK_CERTIFICATION_APPROVED: "true",
  HOTEL_INVENTORY_RATEHAWK_PRODUCTION_KEY_ID: "production-key",
  HOTEL_INVENTORY_RATEHAWK_PRODUCTION_API_KEY: "production-secret",
};

function response(data: unknown) {
  return new Response(JSON.stringify({ status: "ok", data }), {
    headers: { "content-type": "application/json" },
  });
}

function syncOptions() {
  return {
    environment,
    countryIds: [201],
    now: () => new Date("2026-12-25T18:32:13.456Z"),
    saveBatch: vi.fn().mockResolvedValue(undefined),
    saveWatermark: vi.fn().mockResolvedValue(undefined),
    fetcher: vi.fn<typeof fetch>(),
  };
}

describe("RateHawk production catalog", () => {
  it("blocks supplier requests until certification approval", async () => {
    const options = syncOptions();
    await expect(syncRatehawkProductionCatalog({ ...options, environment: {} }))
      .rejects.toMatchObject({ code: "certification_not_approved" });
    expect(options.fetcher).not.toHaveBeenCalled();
  });

  it("imports explicit markets and advances the watermark after saving updates and closures", async () => {
    const options = syncOptions();
    options.fetcher.mockResolvedValueOnce(response({ hids: [123, 124, 123] }))
      .mockResolvedValueOnce(response([
        { hid: 123, name: "Test Hotel", region: { id: 90 }, room_groups: [] },
        { hid: 124, deleted: true },
      ]));
    const result = await syncRatehawkProductionCatalog({
      ...options,
      updatedSince: new Date("2026-12-24T18:32:13.456Z"),
    });
    const [idRequest, contentRequest] = options.fetcher.mock.calls;
    expect(idRequest[0]).toBe("https://api.ratehawk.com/api/content/v1/hotel_ids_by_filter/");
    expect(JSON.parse(String(idRequest[1]?.body))).toEqual({
      country: [201],
      updated_since: "2026-12-24 18:32:13",
    });
    expect(contentRequest[0]).toBe("https://api.ratehawk.com/api/content/v1/hotel_content_by_ids/");
    expect(JSON.parse(String(contentRequest[1]?.body))).toEqual({ hids: [123, 124], language: "en" });
    expect(options.saveBatch).toHaveBeenCalledWith([
      expect.objectContaining({ hotelId: 123, regionId: 90, active: true }),
      expect.objectContaining({ hotelId: 124, active: false }),
    ], result.watermark);
    expect(options.saveWatermark).toHaveBeenCalledWith(result.watermark);
    expect(options.saveBatch.mock.invocationCallOrder[0]).toBeLessThan(options.saveWatermark.mock.invocationCallOrder[0]);
  });

  it("preserves the old watermark when a later content batch is incomplete", async () => {
    const options = syncOptions();
    const firstBatch = Array.from({ length: 25 }, (_, index) => ({ hid: index + 100, deleted: true }));
    options.fetcher.mockResolvedValueOnce(response({ hids: [...firstBatch.map((hotel) => hotel.hid), 150] }))
      .mockResolvedValueOnce(response(firstBatch))
      .mockResolvedValueOnce(response([]));
    await expect(syncRatehawkProductionCatalog(options)).rejects.toThrow("incomplete");
    expect(options.saveBatch).toHaveBeenCalledTimes(1);
    expect(options.saveWatermark).not.toHaveBeenCalled();
  });

  it("pages city candidates at 300 hotels and excludes inactive and unrelated inventory", () => {
    const hotels = Array.from({ length: 302 }, (_, index) => ({
      hotelId: index + 100, regionId: 90, distanceToCenter: 302 - index, active: true,
    }));
    hotels.push({ hotelId: 499, regionId: 91, distanceToCenter: 0, active: true });
    hotels.push({ hotelId: 500, regionId: 90, distanceToCenter: 0, active: false });
    const firstPage = selectRatehawkCityHotelBatch(hotels, [90], 0);
    expect(firstPage.hotelIds).toHaveLength(300);
    expect(firstPage.hotelIds[0]).toBe(401);
    expect(firstPage.hasMore).toBe(true);
    expect(selectRatehawkCityHotelBatch(hotels, [90], 1)).toEqual({ hotelIds: [101, 100], hasMore: false });
  });

  it("reserves a shared slot before requesting rates for imported city candidates", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(response({ hotels: [] }));
    const reserveSearchSlot = vi.fn().mockResolvedValue(undefined);
    const options = {
      environment,
      catalog: [{ hotelId: 500, regionId: 90, distanceToCenter: 1, active: true }],
      regionIds: [90],
      page: 0,
      stay: { checkin: "2027-02-05", checkout: "2027-02-07", residency: "uz", currency: "USD",
        guests: [{ adults: 2, children: [0] }] },
      reserveSearchSlot,
      fetcher,
    };
    await searchRatehawkProductionCity(options);
    expect(reserveSearchSlot).toHaveBeenCalledWith("production-key");
    expect(reserveSearchSlot.mock.invocationCallOrder[0]).toBeLessThan(fetcher.mock.invocationCallOrder[0]);
    expect(fetcher.mock.calls[0][0]).toBe("https://api.ratehawk.com/api/b2b/v3/search/serp/hotels/");
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toMatchObject({ hids: [500], ...options.stay });
    reserveSearchSlot.mockRejectedValueOnce(new Error("Search budget exhausted"));
    await expect(searchRatehawkProductionCity(options)).rejects.toThrow("Search budget exhausted");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
