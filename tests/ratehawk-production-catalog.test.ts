import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { createRatehawkCatalogClient } from "../services/hotel-suppliers/ratehawk-production-catalog.server";

const environment = {
  HOTEL_INVENTORY_RATEHAWK_CONTENT_AUTHORIZED: "true",
  HOTEL_INVENTORY_RATEHAWK_CONTENT_KEY_ID: "content-key",
  HOTEL_INVENTORY_RATEHAWK_CONTENT_API_KEY: "content-secret",
};

function response(data: unknown) {
  return new Response(JSON.stringify({ status: "ok", data }), {
    headers: { "content-type": "application/json" },
  });
}

describe("RateHawk Content API", () => {
  it("requires separate content authorization and rejects reused certification credentials", () => {
    const reserveSlot = vi.fn();
    expect(() => createRatehawkCatalogClient({ environment: {}, reserveSlot }))
      .toThrow("content_not_authorized");
    expect(() => createRatehawkCatalogClient({
      environment: {
        ...environment,
        HOTEL_INVENTORY_RATEHAWK_KEY_ID: "content-key",
        HOTEL_INVENTORY_RATEHAWK_API_KEY: "content-secret",
      },
      reserveSlot,
    })).toThrow("credentials_not_ready");
    expect(reserveSlot).not.toHaveBeenCalled();
  });

  it("discovers filters first and retains closure and region metadata", async () => {
    const reserveSlot = vi.fn().mockResolvedValue(undefined);
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ country: [{ value: "201" }], language: [{ value: "en" }] }))
      .mockResolvedValueOnce(response({ hids: [123, 124, 123] }))
      .mockResolvedValueOnce(response([
        { hid: 123, name: "Test Hotel", region: { id: 90, name: "Los Angeles" }, room_groups: [] },
        { hid: 124, deleted: true },
      ]));
    const catalog = createRatehawkCatalogClient({ environment, reserveSlot, fetcher });
    const ids = await catalog.listHotelIds(201, "2026-12-24T18:32:13.456Z");
    expect(ids).toEqual([123, 124]);
    expect(await catalog.fetchHotels(ids)).toEqual([
      expect.objectContaining({
        hotel_id: 123, region_id: 90, active: true,
        content: expect.objectContaining({ region: { id: 90, name: "Los Angeles" } }),
      }),
      expect.objectContaining({ hotel_id: 124, active: false }),
    ]);
    expect(fetcher.mock.calls[0]).toEqual(["https://api.ratehawk.com/api/content/v1/filter_values",
      expect.objectContaining({ method: "GET", body: undefined })]);
    expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual({
      country: [201], updated_since: "2026-12-24 18:32:13",
    });
    expect(reserveSlot.mock.calls).toEqual([
      ["content-key", "filter_values"], ["content-key", "hotel_ids_by_filter"], ["content-key", "hotel_content_by_ids"],
    ]);
  });

  it("fails incomplete content batches and blocks traffic when the shared budget is exhausted", async () => {
    const reserveSlot = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("exhausted"));
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(response([]));
    const catalog = createRatehawkCatalogClient({ environment, reserveSlot, fetcher });
    await expect(catalog.fetchHotels([101])).rejects.toThrow("incomplete");
    await expect(catalog.fetchHotels([101])).rejects.toThrow("exhausted");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("accepts a country-wide HID list larger than the standard response complexity limit", async () => {
    const hids = Array.from({ length: 100_000 }, (_, index) => 100_000 + index);
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ country: [{ value: "201" }], language: [{ value: "en" }] }))
      .mockResolvedValueOnce(response({ hids }));
    const catalog = createRatehawkCatalogClient({ environment, fetcher, reserveSlot: vi.fn() });
    expect(await catalog.listHotelIds(201, null)).toEqual(hids);
  });
});

describe("RateHawk database catalog", () => {
  it("fences workers, atomically checkpoints batches, and gates ranked city pages on an incremental import", async () => {
    const db = await catalogDatabase();
    const lease = "00000000-0000-4000-8000-000000000001";
    const nextLease = "00000000-0000-4000-8000-000000000002";
    const claim = (id: string) => db.query("select * from public.claim_ratehawk_catalog_import(201, $1)", [id]);
    const finish = (id: string) => db.query("select public.complete_ratehawk_catalog_import(201, $1) as done", [id]);
    const city = (offset: number) => db.query("select * from public.ratehawk_city_hotel_ids('los angeles', $1)", [offset]);
    try {
      expect((await claim(lease)).rows).toHaveLength(1);
      expect((await claim(nextLease)).rows).toHaveLength(0);
      await db.exec("update public.ratehawk_catalog_imports set started_at = now(), pending_hids = array[101,102] where country_id = 201");
      const save = (id: string, offset: number, hotelId: number) => db.query(
        "select public.save_ratehawk_catalog_batch(201, $1, $2, $3::jsonb)",
        [id, offset, JSON.stringify([{ hotel_id: hotelId, region_id: 90, distance_to_center: 100, active: true, content: {} }])],
      );
      await expect(save(nextLease, 0, 101)).rejects.toThrow("checkpoint");
      await expect(save(lease, 0, 999)).rejects.toThrow("pending IDs");
      await save(lease, 0, 101);
      expect((await finish(lease)).rows).toEqual([{ done: false }]);
      await db.exec("update public.ratehawk_catalog_imports set lease_until = now() - interval '1 second' where country_id = 201");
      const resumed = (await claim(nextLease)).rows;
      expect(resumed[0]).toMatchObject({ next_offset: 1, pending_hids: [101, 102] });
      await expect(save(lease, 1, 102)).rejects.toThrow("checkpoint");
      await save(nextLease, 1, 102);
      expect((await finish(nextLease)).rows).toEqual([{ done: true }]);

      await db.exec("insert into public.ratehawk_city_regions values ('los angeles', 201, 90)");
      expect((await city(0)).rows).toEqual([]);
      await db.exec("update public.ratehawk_catalog_imports set started_at = now(), pending_hids = array[]::bigint[] where country_id = 201");
      expect((await finish(nextLease)).rows).toEqual([{ done: true }]);
      await db.exec(`
        insert into public.ratehawk_catalog_hotels
          select 201, id, 90, 1000 - id, true, '{}'::jsonb, now() from generate_series(200, 503) as ids(id);
        update public.ratehawk_catalog_hotels set active = false where hotel_id = 503;
        update public.ratehawk_catalog_hotels set region_id = 91 where hotel_id = 502;
      `);
      const firstPage = (await city(0)).rows;
      expect(firstPage).toHaveLength(301);
      expect(firstPage[0]).toEqual({ hotel_id: 101 });
      expect(firstPage[1]).toEqual({ hotel_id: 102 });
      expect(firstPage[2]).toEqual({ hotel_id: 501 });
      expect((await city(300)).rows).toHaveLength(4);
    } finally {
      await db.close();
    }
  }, 20_000);

  it("enforces a rolling SERP budget across callers and denies public database access", async () => {
    const db = await catalogDatabase();
    try {
      await db.exec(`
        insert into public.ratehawk_request_slots
        select 'production', 'city_serp', clock_timestamp() from generate_series(1, 149);
      `);
      const reserve = (key: string, endpoint: string) => db.query(
        "select public.reserve_ratehawk_request_slot($1, $2) as reserved", [key, endpoint],
      );
      expect((await reserve("production", "city_serp")).rows).toEqual([{ reserved: true }]);
      expect((await reserve("production", "city_serp")).rows).toEqual([{ reserved: false }]);
      expect((await reserve("another-key", "city_serp")).rows).toEqual([{ reserved: true }]);
      expect((await reserve("production", "filter_values")).rows).toEqual([{ reserved: true }]);
      await db.exec("update public.ratehawk_request_slots set reserved_at = now() - interval '61 seconds'");
      expect((await reserve("production", "city_serp")).rows).toEqual([{ reserved: true }]);
      await db.exec("set role anon");
      await expect(db.query("select * from public.ratehawk_catalog_hotels")).rejects.toThrow("permission denied");
      await expect(reserve("production", "city_serp")).rejects.toThrow("permission denied");
    } finally {
      await db.close();
    }
  }, 20_000);
});

async function catalogDatabase() {
  const db = new PGlite();
  await db.exec("create role anon; create role authenticated; create role service_role bypassrls");
  await db.exec(await readFile(new URL("../supabase/migrations/202612250184_ratehawk_production_catalog.sql", import.meta.url), "utf8"));
  return db;
}
